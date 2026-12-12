# FillIt · Sprint 4

FillIt is a local-only click-to-fill browser extension built on WXT, React, and TypeScript.

## Run the extension

From this folder, run `npm run dev` and load WXT's generated development extension in your browser. The dev command binds to `0.0.0.0` so the mobile bridge is reachable over Wi-Fi. Keep that terminal running while using the phone bridge; stop any older process already using port 3000 before restarting it. The content script waits for a user to focus or click an eligible field before it extracts context or shows suggestions. Choosing a suggestion writes through the native DOM value setter and dispatches bubbling `input` and `change` events.

## Stress-test sandbox

WXT builds `entrypoints/sandbox/index.html` as the `sandbox.html` extension page. Open that page from the loaded extension to exercise React controlled fields, a native select, an input-backed custom combobox, a Shadow DOM field, nearby-text matching, and an `about:srcdoc` iframe.

The personas in `core/mockKnowledgeGraph.ts` contain fictional demo values. The extension remains local-first; AI provider calls are opt-in.

## Universal File Bridge

File inputs are intercepted before the host picker opens. The FillIt popover can select persistent Knowledge Vault documents, automatically convert PNG to JPG, iteratively compress JPG files to a field's `data-max-size-kb` limit, and inject the result through `DataTransfer` plus native input/change/drop events.

The first Knowledge Vault visit creates four fictional binary demo assets (two PDF resumes and two PNG portfolio images). Documents can be added or removed from the **DOCUMENTS** section. PDF page slicing is available from the sandbox's **Test #10**.

For phone-to-laptop transfer, focus a file input (or open **Receive from Phone** in the Popup / Knowledge Vault) and scan the QR code from a phone on the **same Wi-Fi network**. Run `npm run dev` (or `npm run relay` for production builds) to host the local LAN relay; the phone encrypts files end-to-end with the key in the URL fragment before sending.

The sandbox includes the form and file-mutator tests. Run `npm run compile` for type-checking and `npm run build` for a production extension bundle.
