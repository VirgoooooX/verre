# Project Archive

## Recording Principles

- Record outcomes, evidence, and maintenance decisions by topic and date.
- Keep sensitive information out of the archive.

## Feature Progress

## Optimizations

## Debug and Retrospectives

### 2026-12-01 — Android swipe to open the conversation drawer

- The early wrapper lacked the complete path from a rightward swipe starting at the left edge to the mobile drawer. The fix connected the native gesture and Android's predictive-back callback to the hosted page's `verre:android-back` listener.
- Check both the APK installed on the phone and the web bundle actually served by the host. The page handles open overlays first and only opens the drawer in the mobile layout. Test the physical edge as well as a start slightly inside the window, since Android can claim the edge as a system back gesture.
- The owner later confirmed the swipe worked. The historical report did not isolate a specific cause for the intermittent recurrence.

### 2026-12-02 — Android file picker returned no attachment

- On Xiaomi HyperOS, the picker returned success with a selected content URI in `ClipData` and no direct data URI. WebView's default `FileChooserParams.parseResult` returned no files, which made the page see a cancellation.
- `MainActivity` reads `ClipData` and falls back to a single data URI. It passes only `content://` URIs with read grants. The host composer accepts images supported by the selected agent. Other files use host-side path references.
- The same-signature Android upgrade passed the build and lint checks. On the phone, the chat composer showed the selected PNG preview, a WebView probe read both PNG and text bytes from one selection, and cancellation worked. No message was sent during verification.
- Related commit: `e2e2b1c`.

## Current Release Milestones

- Android `0.5.5` Debug with the file picker fix was installed over the existing app on the test phone.
