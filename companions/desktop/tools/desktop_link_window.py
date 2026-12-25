"""Drive the real compiled Tauri view on a private Windows desktop."""
import ctypes as C
from ctypes import wintypes as W
import json
from pathlib import Path
import re
import shutil
import socket
import sys
import tempfile
import time
from device_link_smoke import port
from library_ui_smoke import Browser, temporary_profile
from personal_windows import environment
from window_fixture import window_with_pipes

def private_window_capture(app, output):
    """Fallback only for hosts where WebView2 disables its debug endpoint."""
    from PIL import Image
    hwnd = app.process.visible_window()
    assert hwnd
    user=C.WinDLL('user32', use_last_error=True)
    gdi=C.WinDLL('gdi32', use_last_error=True)
    def load(lib,name,ret,*args):
        proc=getattr(lib,name)
        proc.argtypes=args
        proc.restype=ret
        return proc
    owner=W.DWORD()
    load(user,"GetWindowThreadProcessId",W.DWORD,W.HWND,C.POINTER(W.DWORD))(hwnd,C.byref(owner))
    assert owner.value == app.process.pid
    bounds=W.RECT()
    assert load(user,'GetClientRect',W.BOOL,W.HWND,C.POINTER(W.RECT))(hwnd,C.byref(bounds))
    width,height=bounds.right,bounds.bottom
    assert width>600 and height>400
    dc=load(user,'GetDC',W.HDC,W.HWND)(hwnd)
    memory=load(gdi,'CreateCompatibleDC',W.HDC,W.HDC)(dc)
    bitmap=load(gdi,'CreateCompatibleBitmap',W.HBITMAP,W.HDC,C.c_int,C.c_int)(dc,width,height)
    select=load(gdi,'SelectObject',W.HANDLE,W.HDC,W.HANDLE)
    old=select(memory,bitmap)
    try:
        assert load(user,'PrintWindow',W.BOOL,W.HWND,W.HDC,W.UINT)(hwnd,memory,3)
        data=C.create_string_buffer(width*height*4)
        assert load(gdi,"GetBitmapBits",W.LONG,W.HBITMAP,W.LONG,C.c_void_p)(bitmap,len(data),data)==len(data)
        capture=Image.frombytes("RGB",(width,height),data.raw,"raw","BGRX")
        assert capture.getcolors(maxcolors=20) is None, 'Window did not render'
        capture.save(output)
    finally:
        select(memory,old)
        load(gdi,"DeleteObject",W.BOOL,W.HANDLE)(bitmap)
        load(gdi,"DeleteDC",W.BOOL,W.HDC)(memory)
        load(user,"ReleaseDC",C.c_int,W.HWND,W.HDC)(hwnd,dc)

def main():
    scratch=Path(sys.argv[1]).resolve(strict=True)
    origin=sys.argv[2]
    pilot=Path(sys.argv[3]).resolve(strict=True)
    output=Path(sys.argv[4]).resolve(strict=True)
    faults=Path(sys.argv[5]).resolve(strict=True)
    assert faults.parent==Path(tempfile.gettempdir()).resolve(strict=True) and faults.name.startswith('omnilist-link-fault-')
    assert scratch.parent==Path(tempfile.gettempdir()).resolve(strict=True) and scratch.name.startswith("omnilist-pilot-")
    assert re.fullmatch(r'http://127\.0\.0\.1:\d+',origin)
    assert pilot.name=='pilot-window.exe'
    with temporary_profile('omnilist-updater-',scratch) as root:
        app=root/'app'/'pilot-window.exe'
        app.parent.mkdir()
        shutil.copyfile(pilot,app)
        data=root/'data'
        shutil.copytree(scratch/'desktop',data)
        saves=data/'RenPy'
        web=root/'webview'
        web.mkdir()
        saves.mkdir(exist_ok=True)
        debug=port()
        env=environment(scratch)
        env.update(WEBVIEW2_USER_DATA_FOLDER=str(web), RENPY_PATH_TO_SAVES=str(saves),
            NO_PROXY='localhost,127.0.0.1', OMNILIST_TEST_ORIGIN=origin,
            WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(f"--remote-debugging-port={debug} --disable-gpu "
                "--disable-component-update --disable-background-networking --disable-sync --disable-quic "
                '--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost"'))
        args=[app,'--data',data,'--update-pilot',origin+'/latest.json']
        with window_with_pipes(args,env) as ui:
            def wait(expr):
                deadline=time.monotonic()+65
                while time.monotonic()<deadline:
                    if ui.evaluate(expr):return
                    time.sleep(.12)
                sample=ui.evaluate("document.querySelector('.notice')?.textContent || document.querySelector('dialog[open] [role=status]')?.textContent || document.querySelector('h1')?.innerText")
                raise RuntimeError('Condition failed '+expr+' ('+str(sample)+')')
            def click(label,scope="document"):
                match=scope+'''.querySelectorAll("button")'''
                wait("(()=>{const btn=[..."+match+"].find(el=>!el.disabled && el.offsetWidth && (el.innerText.trim().startsWith("+json.dumps(label)+") || el.getAttribute('aria-label')==="+json.dumps(label)+"));if(!btn)return false;btn.click();return true})()")
            def counts(seq):
                wait("JSON.stringify([...document.querySelectorAll('.counts strong')].map(el=>+el.innerText))==="+json.dumps(json.dumps(seq,separators=(',',':'))))
            wait("!!document.querySelector('nav')")
            hwnd=ui.process.visible_window()
            assert hwnd
            set_pos=C.WinDLL("user32",use_last_error=True).SetWindowPos
            set_pos.argtypes=[W.HWND,W.HWND,C.c_int,C.c_int,C.c_int,C.c_int,W.UINT]
            assert set_pos(hwnd,None,0,0,1430,1040,0x16)
            debug_browser=None
            try:
                with socket.create_connection(("127.0.0.1",debug),timeout=1): pass
                debug_browser=Browser(debug,matches=lambda target: 'tauri.localhost' in str(target))
            except OSError: pass
            def shot(name):
                ui.evaluate("document.querySelector('main').scrollTop=0")
                time.sleep(.4)
                assert ui.evaluate("document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth+1")
                if debug_browser: debug_browser.screenshot(output,name+".png",1400,935)
                else: private_window_capture(ui,output/(name+".png"))
                print('Captured '+name+' from private WebView2',flush=True)
            try:
                click("Link games")
                counts([1,34,30,3,7])
                shot('01-link-games')
                click("Account match")
                wait("document.querySelectorAll('.cells[data-media]').length===1")
                assert ui.evaluate("document.querySelector('article').innerText.includes('Completed')")
                click('Page, ID or history gaps')
                wait("document.querySelectorAll('.cells[data-media]').length===7")
                click('Ready to link')
                ui.input("input[aria-label='Search games']","After the Monsoon")
                wait("document.querySelectorAll('.cells[data-media]').length===1")
                click("Link all verified matches")
                wait("document.querySelector('dialog[open] h2')?.innerText.includes('1 game')")
                assert ui.evaluate("document.querySelector('dialog[open]').innerText.includes('2 copies')")
                click("Cancel")
                ui.input("input[aria-label='Search games']","")
                wait("document.querySelector('.paging').innerText.includes('Page 1 of 2')")
                click("Next")
                wait("document.querySelector('.paging').innerText.includes('Page 2 of 2')")
                click("Link all verified matches")
                wait("document.querySelector('dialog[open] h2')?.innerText.includes('30 games')")
                assert ui.evaluate("document.querySelectorAll('dialog[open] .review-row').length===30")
                shot('02-preview')
                click("Link 30 games")
                counts([30,5,0,3,5])
                click("No match recorded")
                shot('03-remaining')
                click("Deferred")
                click("Retry deferred lookups")
                wait("document.querySelector('dialog[open] h2')?.innerText.includes('1 game')")
                click("Cancel")
                click("No match recorded")
                click('Compare catalog')
                wait("document.querySelector('.notice')?.innerText.includes('1 copy with suggestions')")
                click("Needs identification")
                click("Review ID")
                wait("document.querySelector('dialog[open]')?.innerText.includes('Package and provider titles')")
                click("Search catalog")
                wait("document.querySelector('dialog[open] .suggestions')?.innerText.includes('Catalog search')")
                assert ui.evaluate("!document.querySelector('dialog[open]').innerText.includes('No exact F95 references')")
                assert ui.evaluate("document.querySelector('dialog[open] .suggestions').innerText.includes('487341')")
                ui.input("input[aria-label='F95 ID or URL']","https://f95zone.to/threads/orchard-summer.487341/")
                click("Check ID")
                wait("document.querySelector('.selection-preview')?.innerText.includes('487341')")
                shot('04-confirm-id')
                click("Confirm 487341 and next")
                wait("document.querySelector('dialog[open] h2')?.innerText.includes('Paper Wings')")
                click("Close")
                counts([30,5,1,2,4])
                assert ui.evaluate("document.querySelector('main').scrollWidth===document.querySelector('main').clientWidth")
                (faults/'unavailable').write_text("fail the next proof")
                click("Refresh account")
                wait("document.querySelector('.notice')?.innerText.includes('Membership is unknown')")
                assert ui.evaluate("document.querySelectorAll('.counts button:disabled').length===4")
                shot("05-refresh-unavailable")
                (faults/'unavailable').unlink()
                click("Refresh account")
                counts([30,5,1,2,4])
                assert set_pos(hwnd,None,0,0,820,700,0x16)
                wait("window.innerWidth<930")
                assert ui.evaluate("document.querySelector('main').scrollWidth===document.querySelector('main').clientWidth")
                print('PASS compiled Desktop pagination, all 30 selections, deferred readback, manual recompare, paste, confirm and advance.',flush=True)
            finally:
                if debug_browser:debug_browser.socket.close()

if __name__=='__main__':main()
