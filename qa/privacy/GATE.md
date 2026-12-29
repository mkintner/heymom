# HeyMom privacy and call checks

[How to run the tests](../../CONTRIBUTING.md#test-your-work) · [HTTP protocol](../../docs/protocol.md) · [Room lifecycle](../../docs/rooms.md)

These are the checks for the public, self-hosted app. Use a local test server and simulated callers. The [official site](https://heymom.me/#privacy) describes its own visit and call statistics separately.

## Reading the results

The labels in the [API tests](api.test.mjs) and [browser tests](ui.test.mjs) refer to these groups. A failed test names the behavior to investigate.

| IDs | What to check |
| --- | --- |
| A1–A3 | A six-digit code preserves leading zeros, expires within ten minutes and stops working on use, replacement or room closure. |
| A4–A6 | The host approves one guest. A repeated or simultaneous submission cannot add a third person or displace the first guest. |
| A7–A9 | Limit failed joins and new rooms. Give each participant a distinct credential. Use the same error for wrong, expired and consumed codes. |
| I1–I2 | The credential determines the room and role. Revoke access on departure, decline or expiry. |
| I3–I5 | Restrict temporary relay credentials to admitted callers in active rooms. Check request origins, message sizes, types and rates. Keep room data out of health responses. |
| L1–L5 | Clean up unjoined, ended and expired rooms. Allow a bounded reconnect window. A declined or timed-out guest loses access. |
| G1–G4 | Keep codes and credentials out of URLs, logs and errors. Check browser storage, third-party requests, response caching and indexing. |
| C1–C2 | Host approval starts no capture. Each caller chooses to enable the microphone. Enabling audio leaves the camera off. |
| C3–C5 | Each share starts with a click. Test both stop controls, ending the call and closing the tab. Check that the relevant tracks end. |
| C6–C9 | Mute silences the sender. Permission refusal and picker cancellation leave no unwanted capture. Only one person shares at a time. The app does not record calls. |

## Check on real devices

The browser suite uses separate Chrome contexts, simulated devices and a canvas in place of the system screen picker. The [guidance tests](../../tests/media/guidance.test.mjs) check the microphone and camera prompts. The [call feature tests](../../tests/media/call-features.test.mjs) check chat, clocks and snapshot review.

For a release check, use two devices on different networks. Try declining a request, allowing the microphone, leaving the camera off, sharing a harmless tab, stopping from the browser and ending the call. Verify that both devices stop capture. Report the devices and browsers you checked, and leave call codes, credentials, addresses and private images out of reports.
