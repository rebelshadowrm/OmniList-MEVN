const message = document.querySelector('#message');
document.querySelector('#libraryName').textContent=chrome.runtime.getManifest().name;
document.querySelector('#side').onclick = async () => {
  try {
    await chrome.sidePanel.open({windowId: (await chrome.windows.getCurrent()).id});
    window.close();
  } catch (error) {
    message.textContent = error.message;
  }
};
document.querySelector('#library').onclick = () => chrome.runtime.openOptionsPage().then(() => window.close());
