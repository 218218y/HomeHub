# HomeHub display behavior

## Theme authority

Every application opens light in a browser or origin where nothing was chosen yet (a new device, the cloud site, the remote gateway). A choice on Home applies to every application; a choice inside one application applies to it until the next choice on Home.

| Page | Startup | While the page is open |
| --- | --- | --- |
| Home, management, Lighting, Switcher, AirCare | Valid preference in that application's browser storage, then light. | An explicit user choice updates the controls, document and theme color. Changes from another tab apply within the same origin. |
| Camera and recordings | Camera's own valid preference, then the light/dark fragment from Home, then light. The fragment is removed after reading. | A choice on the page is saved for the next visit and wins over the fragment. |
| Climate | A light or dark theme stored by the service (cached in the browser), then light. The service's stored "system" is the historical default and is not treated as a choice. | The service is authoritative. A pending selection applies immediately to the current page. The cache changes only on accepted data, and a rejected write restores the confirmed theme. |
| Dreame | Local language and direction, with the light palette. | Language changes apply to the document and are saved when storage is available. |
| LAN portal | Light, unless a palette was chosen in the portal. | Its application list is populated after authentication. |
| Cloud site shell | Always light, including the opening screen and the installed app's splash (`homehub.webmanifest`). | The gateway pages in its frame keep the theme chosen there; the shell does not follow them. |

Navigation from a hydrated Home page to Camera carries only the two supported palette values.

## Palette

`shared/ui/presentation.css` defines the colours of every application under nine names: `--page`, `--surface`, `--raised`, `--edge`, `--text`, `--muted`, `--accent`, `--accent-soft` and `--warn`. The comment at its top says what each one is for. An application picks its values with `data-presentation` on the `html` element, and shared components use these names without a fallback. A colour that one application alone needs stays in its own style sheet under another name. `tests/presentation-assets.test.mjs` refuses a second definition of a palette name and a name that nothing defines.

The same file holds one scale for text (`--text-2xs` to `--text-4xl`, 10 to 24px), weight (`--weight-medium` to `--weight-bold`) and corners (`--radius-xs` to `--radius-pill`). Only sizes of 28px or more, fluid sizes (`clamp`, `em`), circles and the corners of a drawing keep a value of their own; `tests/presentation-assets.test.mjs` rejects any other. The scale is in `rem`, so text follows the text size that the browser is set to. Spacing has no scale: the dense screens of the cameras and of Dreame were tuned one by one. The typeface of every page is Heebo, under the name `--font`. Its two files lie beside `presentation.css` on every server, and browsers keep them for a week. `cloud-web/site.css` declares it again, because the cloud site does not load the shared style sheet. Only the clocks of the recordings use a monospaced font.

## Questions before an action

The frame of the cloud site is sandboxed without `allow-modals`, so a browser suppresses `confirm()` there and answers no. A question before an action that the gateway allows is therefore part of the page. `useConfirmation` in `shared/ui/react` asks it for the management page, Lighting, AirCare and Dreame, and its style is in `shared/ui/presentation.css`, which every page loads. Dreame passes the labels, because it has more than one language (`useQuestion`). Unlike `confirm()`, the question leaves the page running, so a robot can finish its work or start another while it is open. An action of Dreame is therefore checked again after the answer, and one that is no longer the action that was asked about is not sent; the page says so.

## Screen readers and the keyboard

`tests/accessibility.test.mjs` opens every screen in `tests/screens.mjs` in Edge, light and dark, at desktop and phone width. It refuses a broken rule of axe-core (WCAG 2.2 A and AA, and its best practices), a control that the Tab key reaches outside the screen, and a focus that cannot be seen. It also opens each menu, dialog and page that those screens offer without sending anything to a device. A new screen is added to `tests/screens.mjs`. axe-core cannot measure the contrast of text over a gradient or an image, and no check here replaces listening to a page with a real screen reader.

## Camera catalogue and map views

- A cached Camera tile is presentation data. An unverified tile can show its existing layout and let the user stop a queued request, mute or leave an open view. New playback, retries and actions requiring current capabilities depend on catalogue verification. An existing player follows the playback policy and can close independently of the catalogue.
- A measured Dreame map opens with a valid cached view when available. A different view received later is saved for the next visit and offered as an explicit choice. A save conflict keeps the current geometry visible and lets the user apply the newer server view or save their own view again.

## Checks on the installed system

1. In Windows Edge, open Home on a cold start. Visit cameras, recordings, Dreame and each device app. Check navigation back to Home, browser Back/Forward, keyboard focus, reduced motion and light/dark where supported.
2. With a live camera open, refresh the catalogue while the source is unavailable. Check mute, exit from fullscreen and stop. Restore the source and verify the stopped camera stays stopped. Use a test device or a maintenance window.
3. For HLC7, check live video and audio, basic recording playback at 1×, and release after leaving the page. Verify the installer and shortcut icon in Explorer and the favicon in Edge.
4. Record the Windows DPI and Edge zoom used, and the package commit. For measured performance, repeat the same navigation against the previous and new installations with the same configuration. Record CPU, GPU, memory and open streams/readers separately from first paint and first video frame.
