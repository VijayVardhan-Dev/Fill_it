# FillIt · Sprint 4

FillIt is a local-only click-to-fill browser extension built on WXT, React, TypeScript, and Tailwind CSS.

## Run the extension

From this folder, run `npm run dev` and load WXT's generated development extension in your browser. The dev command binds to `0.0.0.0` so the mobile bridge is reachable over Wi-Fi. Keep that terminal running while using the phone bridge; stop any older process already using port 3000 before restarting it. The content script waits for a user to focus or click an eligible field before it extracts context or shows suggestions. Choosing a suggestion writes through the native DOM value setter and dispatches bubbling `input` and `change` events.

## Stress-test sandbox

WXT builds `entrypoints/sandbox/index.html` as the `sandbox.html` extension page. Open that page from the loaded extension to exercise React controlled fields, a native select, an input-backed custom combobox, a Shadow DOM field, nearby-text matching, and an `about:srcdoc` iframe.

The personas in `core/mockKnowledgeGraph.ts` contain fictional demo values. The extension remains local-first; AI provider calls are opt-in.

## Universal File Bridge

File inputs are intercepted before the host picker opens. The FillIt popover can select persistent Knowledge Vault documents, automatically convert PNG to JPG, iteratively compress JPG files to a field's `data-max-size-kb` limit, and inject the result through `DataTransfer` plus native input/change/drop events.

The first Knowledge Vault visit creates four fictional binary demo assets (two PDF resumes and two PNG portfolio images). Documents can be added or removed from the **DOCUMENTS** section. PDF page slicing is available from the sandbox's **Test #10**.

For cross-device transfer, choose **QR Bridge** on a file field and scan the generated public `bridge.html` link from a phone. `npm run dev:bridge` starts WXT with an ephemeral localtunnel URL and a RAM-only pipe. The phone encrypts the file with the key in the URL fragment before uploading; the relay never receives that key and stores no payload on disk.

The FillIt bridge itself does not require authentication. If `loca.lt` displays a tunnel-password page, that is localtunnel's anti-abuse gate: open `https://loca.lt/mytunnelpassword` on the laptop, then enter that value on the phone once. It cannot be disabled by the extension because it is enforced by the third-party tunnel service.

The sandbox includes the form and file-mutator tests. Run `npm run compile` for type-checking and `npm run build` for a production extension bundle.
