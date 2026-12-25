"""Create an isolated updater-pilot workload from an offline profile backup.

Only counts, numeric flags, relation structure and synthetic values enter the
fixture. It cannot see the original account or any of its game directories.
"""
from pathlib import Path
from contextlib import closing
import hashlib
import json
import os
import sqlite3
import sys

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1] / 'startup_perf'))
from fixture import resolve, dump, USER, BENCH


def remap(folder, tag, filename):
    home, cfg = resolve(tag)
    root = home / 'games' / 'offline-fixture'
    assert not root.exists() and root.resolve().is_relative_to(home)
    origin = 'http://127.0.0.1:%d/' % cfg['port']
    assert hashlib.sha256((origin + '\0' + USER).encode()).hexdigest() == cfg['owner']
    manifest = json.loads((folder / 'snapshot.json').read_text(encoding='utf8'))
    source = folder / 'library.sqlite3'
    assert manifest['databases'][source.name]['sha256'] == hashlib.sha256(source.read_bytes()).hexdigest()
    assert filename.resolve().parent == BENCH and filename.suffix == '.db'
    filename.touch(exist_ok=False)
    def ro(path):
        return sqlite3.connect(path.resolve(strict=True).as_uri()+'?mode=ro', uri=True)

    with closing(ro(source)) as lib, closing(ro(home / 'baseline.db')) as starter, closing(sqlite3.connect(filename)) as db:
        starter.backup(db)
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('INSERT INTO root VALUES(?)', (str(root),))
        db.execute("INSERT INTO scan_state(path,state) VALUES(?,'complete')", (str(root),))
        media = {}
        installs = {}
        pages = {}
        tracking = {}
        threads = {}
        def work(w):
            return threads.setdefault(w, str(8000000 + len(threads)))

        def ident(m):
            return media[m][0]
        for no, (m,) in enumerate(lib.execute('SELECT id FROM media ORDER BY rowid')):
            media[m] = (f'fixture-game-{no}', f'Replay game {no:04d}')
            db.execute('INSERT INTO media VALUES(?,?)', media[m])
        for no, (inst, m, av, size) in enumerate(lib.execute(
                'SELECT id,media_id,available,length(details) FROM installation i '
                'LEFT JOIN observation o ON i.id=o.installation ORDER BY i.rowid')):
            k = f'copy-{no}'
            p = str(root / k)
            t = media[m][1]
            details = dict(engine="Ren'Py", titleSource='declared', coverage='Fixture',
                           launchers=['Test.exe'], locations=[], fingerprint=f'{no+1:064x}',
                           fileIdentity={'title': t}, padding='x' * max(0, (size or 0) - 230))
            db.execute('INSERT INTO installation VALUES(?,?,?,?,?,?,?,?)',
                       (k, ident(m), p, str(root), t, '1.0', 'Test.exe', av))
            db.execute('INSERT INTO observation VALUES(?,?)', (k, dump(details)))
            digest = hashlib.sha256(dump([p, t, 'Test.exe', "Ren'Py", None, {'title': t}, None]).encode()).hexdigest()
            installs[inst] = (k, t, digest)
        for inst, package in lib.execute('SELECT installation,package FROM embedded_copy'):
            db.execute('INSERT INTO embedded_copy VALUES(?,?)', (installs[inst][0], installs[package][0]))
        for inst, m in lib.execute('SELECT installation,media FROM discovery_origin'):
            db.execute('INSERT INTO discovery_origin VALUES(?,?)', (installs[inst][0], ident(m)))
        for inst, count in lib.execute('SELECT installation,count(*) FROM version_seen GROUP BY installation'):
            for x in range(count):
                db.execute('INSERT INTO version_seen(installation,version) VALUES(?,?)', (installs[inst][0], f'1.{x}'))
        for inst, count in lib.execute('SELECT installation,count(*) FROM save_location GROUP BY installation'):
            for x in range(count):
                db.execute('INSERT INTO save_location VALUES(?,?)',
                          (installs[inst][0], str(root / installs[inst][0] / f'local{x}')))
        for no, (inst, th, suggested, count) in enumerate(lib.execute(
                "SELECT d.installation, json_extract(c.thread,'$.id'), json_extract(d.decision,'$.thread.id'), "
                "json_array_length(d.decision,'$.candidates') FROM f95_lookup d LEFT JOIN f95_confirmation c "
                "ON c.installation=d.installation AND c.evidence=d.evidence")):
            k, t, ev = installs[inst]
            proposal = th or suggested
            item = dict(id=work(proposal), title=t, creator='Test') if proposal else None
            decision = dict(thread=item, reason='file_title_match' if item else 'no_title_candidate',
                candidates=[dict(id=str(9100000 + i), title=f'Example {i}', creator='Test') for i in range(count or 0)],
                queries=[], failure=None)
            db.execute('INSERT INTO f95_lookup VALUES(?,?,?)', (k, ev, dump(decision)))
            if th:
                db.execute('INSERT INTO f95_confirmation VALUES(?,?,?)', (k, ev, dump(item)))
        for no, (resource, page, ref, rev) in enumerate(lib.execute(
                "SELECT resource,json_extract(value,'$.media.id'),json_extract(value,'$.media.externalRefs[0].externalId'),"
                "revision FROM companion_change WHERE kind='tracking' ORDER BY rowid")):
            tr = f'{2000000 + no:024x}'
            tracking[resource] = tr
            data = None
            if page:
                entity = pages.setdefault(page, f'{3000000 + len(pages):024x}')
                refs = [dict(domain='GAME', provider='F95', externalId=work(ref), verification='verified')] if ref else []
                data = dict(id=tr, media=dict(id=entity, title=f'Replay page {no:04d}', domain='GAME', kind='GAME',
                            provisional=False, workState='identified' if ref else 'details-under-review', externalRefs=refs),
                            verifiedProviders=['F95'] if ref else [], savedWorkRevision=1, visibility='public',
                            revision=rev, status='playing', rating=None, following=False, accountInstalledVersion='1.0')
            db.execute('INSERT INTO companion_change VALUES(?,?,?,?,?,?)',
                       (origin, USER, 'tracking', tr, rev, dump(data)))
        for m, p in lib.execute('SELECT media,entity FROM desktop_account_media'):
            if p in pages:
                db.execute('INSERT INTO desktop_account_media VALUES(?,?)', (ident(m), pages[p]))
        for m, tr in lib.execute('SELECT media,entity FROM desktop_enrollment'):
            if tr in tracking:
                db.execute('INSERT INTO desktop_enrollment VALUES(?,?)', (ident(m), tracking[tr]))
        for m, p in lib.execute('SELECT media,entity FROM companion_link'):
            if p in pages:
                db.execute('INSERT INTO companion_link VALUES(?,?,?)', (origin, pages[p], ident(m)))
        for no, (external, size) in enumerate(lib.execute('SELECT external_id,length(value) FROM companion_interest')):
            tid = work(external)
            item = dict(title=f'Example {no}', id=f'{4000000 + no:024x}', revision=1, state='discovered',
                        verified=False, conflict=False, details={'description':'x'*max(10, size-160)})
            db.execute('INSERT INTO companion_interest VALUES(?,?,?,?,?)', (origin, USER,'F95', tid, dump(item)))
        db.execute('INSERT OR REPLACE INTO companion_interest_coverage VALUES(?,?,1)', (origin, USER))
        db.commit()
        assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert not db.execute('PRAGMA foreign_key_check').fetchall()
        assert all(Path(p.removeprefix('\\\\?\\')).resolve().is_relative_to(home) for p, in db.execute('SELECT path FROM root'))
        assert all(u==origin and a==USER for u, a in db.execute('SELECT DISTINCT origin, account FROM companion_change'))
        print('Replayed safe copy counts', {k:db.execute('SELECT count(*) FROM '+k).fetchone()[0] for k in
              ['installation','media','observation','companion_change','companion_interest','f95_lookup','version_seen']})

if __name__ == '__main__':
    remap(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
