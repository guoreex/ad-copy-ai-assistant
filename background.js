// Ad Copy AI Assistant - background script

console.log('Ad Copy AI Assistant - background service started');

// Open the side panel when the user clicks the extension icon.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error('Failed to set side panel behavior:', error));

chrome.runtime.onInstalled.addListener(function(details) {
  console.log('Extension event:', details.reason);

  chrome.contextMenus.create({
    id: 'openSidePanel',
    title: 'Open ad assistant in the side panel',
    contexts: ['all']
  });
});

chrome.contextMenus.onClicked.addListener(function(info, tab) {
  if (info.menuItemId === 'openSidePanel') {
    chrome.sidePanel.open({ windowId: tab.windowId });
  }
});

chrome.runtime.onMessage.addListener(function(request, sender, sendResponse) {
  if (request.action === 'ping') {
    sendResponse({ status: 'ok', timestamp: Date.now() });
  }
  return true;
});
