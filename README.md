# Ad Copy AI Assistant (for learning and research)

Public source for a Chrome side panel extension. It shows how to call a multimodal model, collect text and images from the current page, and read media addresses on pages that require a signed-in browser.

## Disclaimer

This repository is **for learning and research only**.

- The author **makes no copyright warranty**. Publishing this source, the sample prompts, the icons, or the bundled third-party component does not transfer, license, or guarantee any rights. Copyright in page content, video, and images stays with the original rightsholders.
- The author **accepts no liability for any use**. Anyone who downloads, modifies, loads, or uses this project must follow applicable law, site terms, and model-provider terms, and is solely responsible for the consequences.
- The project is provided **as is**. It is not warranted to be available, safe, maintained, or compatible with any website or model API.

Do not use this project to infringe copyright, bypass payment or access controls, or break the law.

## Do not commit secrets

This folder ships `config.example.json` with an empty `apiKey`.

1. Copy `config.example.json` to `config.json`.
2. Put **your own** base URL, model id, and API key in `config.json`.
3. `config.json` is listed in `.gitignore`. Do not push it.

During normal use the key lives in `chrome.storage.local`. `config.json` is only a local fallback when that storage is empty.

## Load it locally

1. Open `chrome://extensions`.
2. Turn on Developer mode.
3. Choose "Load unpacked" and select this directory (the folder that contains `manifest.json`).

## What it does

- Reads the current page's text and images, drops blank lines, and sends them to the model.
- Stores prompt templates in the config file, with import and export.
- Adds local images or video, or a public URL, to the chat.
- Page video: a directly reachable URL is sent as a link. Files that need a login are read inside the current tab. HLS (m3u8) segments are merged locally. DRM streams cannot be exported.
- Before a Bailian temporary upload, the extension reads the model policy and uses the smaller of that limit and 1GB.

The sample endpoint is Alibaba Cloud Model Studio compatible mode. Follow the official limits for the model you select.

## Third-party code

- `mux.min.js` remuxes MPEG-TS into MP4. Upstream is [mux.js](https://github.com/videojs/mux.js), Apache-2.0. The license notice in the file header is unchanged.

## Publish only this directory

Use this folder as the root of the Git repository. Do not push the parent extension directory. Its `config.json` contains a real API key.
