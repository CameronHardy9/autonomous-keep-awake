# Autonomous Keep Awake

A Chrome browser extension to extend idle session timeouts for the Applitools Autonomous Interactive Browser.

## Overview

The keep-awake timer only counts down when the user is idle on the tab. If the user is active, the timer stays full. This acts to only extend idle session timeout, not an overall session limit. For example, with a configured limit of 30 minutes: a user is active for 13 minutes before going idle > keep-awake timer dismisses prompts for 30 minutes > "Are you still there?" prompt appears to the user within 5 minutes of the keep-awake timer expiring > session disconnects 60 seconds later if nobody clicks "Continue" > total session time is about 44–49 minutes, depending on the timing of the "Are you still there?" prompt.

The extension currently functions as such:

## Core job

- Clicks "Continue" on the "Are you still there?" prompt so an idle Interactive Browser session isn't disconnected.

- Does this only while a session is open, the toggle is on, and the time limit hasn't run out.

- Clicks each prompt once, and again every 5 seconds only if it's still showing.

## Session detection

- Detects a session starting or ending from whichever signal changes first: the session-start API call, the remote-browser connection, or the remote-browser element on the page.

- Uses the ID returned when a session starts so each new session gets a new timer.

- If the same session reconnects (for example after a dropped connection), it keeps its existing timer.

- If the app switches a session to a new connection, the session stays open until the last connection closes.

- Clears the timer when the page is refreshed or the tab is closed.

## Time limit

- Counts down only while the user is idle, so the timer restarts whenever they interact.

- Counts real clicks and key presses as activity, the same way the app does.

- Treats a real click on "Continue" as activity, so it restarts the timer.

- Stops clicking "Continue" once the limit is reached, so the app's normal disconnect happens.

- Reads the limit (`keepAwakeTimeoutMinutes`, in minutes) from a config file set by Applitools at the start of each session. Accepts whole numbers from 0 to 180; anything else, or a failed request, falls back to 30 minutes.

- Locks the limit for the whole session, with no setting in the extension to change it.

## Per-tab behavior

- Gives each tab its own session, timer, and badge, so several sessions can be timed at once.

## Badge

- Shows the minutes left on the extension icon for that tab.

- Turns green above 10 minutes, yellow from 6 to 10, and red at 5 minutes and under.

- Shows a red `!` when the limit is reached, until a new session starts or the page reloads.

- Shows a red `!` when the connection to the interactive browser drops while the page still shows it as connected, until a new session starts or the page reloads.

## Popup

- Shows an on/off toggle, saved across browser restarts and on by default.

- Shows the session status: "No active session", "N min left", "Limit reached…", or "Connection lost…".

- Explains what the extension does and includes the current limit in minutes.

- On any page other than the custom flow editor (checked by URL), shows only a message asking the user to go there.

## Hosts and safety

- Runs on `autonomous.applitools.com` and the dedicated `*autonomous.applitools.com` hosts, and stays inactive on every other site.

- Only watches the page's network traffic and never changes it.

- Sends no cookies with the config request and gives up on it after 5 seconds.

## Permissions

Every permission and site the extension asks for, and why. CI checks that each one in `src/manifest.json` is listed here with a reason.

| Permission or site | Why the extension needs it |
|--------------------|----------------------------|
| `storage` | Remembers the on/off toggle, keeps each tab's session timer while the browser is open, and stores the debug log on this computer when it's turned on |
| `alarms` | Turns the badge to `!` when a session's time limit runs out, and refreshes the minutes left on the badge once a minute |
| `https://applitools.com/docs/config/extension/*` | Fetches the time limit set by Applitools, without sending cookies |
| `*://*.applitools.com/*` | Runs on Autonomous pages to detect the Interactive Browser session and click "Continue" on the inactivity prompt. Dedicated Autonomous hosts can't be matched more narrowly, so the extension checks the hostname and does nothing on other Applitools sites |

## Debug log

Off by default, and not linked from the extension. To capture a log while looking into a problem:

1. Find the extension's ID on `chrome://extensions`, then open `chrome-extension://<ID>/debug.html`.
2. Click "Turn on", then repeat the problem. Tabs that are already open start logging right away.
3. Click "Copy all" and paste the log wherever it's needed. Click "Turn off" when done.

The log records what the extension sees in Autonomous tabs (sessions, prompts, connections, timers). It stays on that computer and is never sent anywhere. Page logs are deleted after 3 days, and only the 5 most recent are kept. "Clear logs" deletes them all.

## Install

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and select the `src` folder in this repo.
3. Refresh any open Autonomous tabs.

## Development

The extension is everything in `src/`, with no build step. The rest of the repo is tests and CI.

- Run the tests with Node 22.22 or later (`.nvmrc` pins 24): `npm ci`, then `npm test`.
- Tests run on every pull request and every push to `main`.
- A pull request that changes `src/` must also raise `version` in `src/manifest.json`. Check with `npm run check-version`.
- `npm run package` builds the zip for the Chrome Web Store in `dist/`, from the contents of `src/`.

## Releases

When a new version in `src/manifest.json` reaches `main`, the Release workflow runs the tests, tags the commit `v<version>`, and publishes a GitHub release with the extension zip attached. Download the zip from the [releases page](https://github.com/CameronHardy9/autonomous-keep-awake/releases) to load it unpacked or upload it to the Chrome Web Store.
