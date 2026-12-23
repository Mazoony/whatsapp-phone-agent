# eShool learning agents

This repository contains the eShool WhatsApp and Telegram learning agents, a local admin dashboard, and the shared lesson and student services they use.

## Requirements

- Node.js with npm
- A Gemini API key, or a configured local Ollama instance, for AI-powered replies
- WhatsApp and/or Telegram credentials for the agent you want to run

## Setup

From the repository root, install dependencies and create your local environment file:

```powershell
npm install
Copy-Item .env.example .env
```

Edit `.env` and add only the credentials and settings needed for your setup. Never commit `.env`, Telegram sessions, WhatsApp authentication folders, or private student data.

For Telegram, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_GROUP_ID`. To route additional class groups, set `TELEGRAM_CLASS_GROUPS` to a JSON object mapping group IDs to grade keys, for example:

```text
TELEGRAM_CLASS_GROUPS={"-1001234567890":"grade_2_secondary"}
```

In a configured lessons group, `/lesson` privately sends the student the available course tracks. The student must start the bot in a private chat first, then choose `/grammar`, `/spine`, or `/literature` there. `/grammar` in the group still starts the grammar lesson directly.

The Telegram overview also records how many times each supported student command is used and how many distinct students use it. Counts start when command tracking is deployed; earlier usage cannot be reconstructed.

The Telegram dashboard's **Bot messages** section edits reusable command, onboarding, course, lesson-navigation, payment, goal, and reminder messages. It displays successful send counts, tracked from when counting is deployed; previous sends are not reconstructed. Save changes to apply them to the bot's next matching reply; required placeholders shown in the editor must remain in the message. When exercise answers need correction, the bot identifies the remaining question and explains how to reply without repeating accepted answers. Lesson-specific introductions, captions, tasks, and answer keys are edited in **Lessons & curriculum**.

The Telegram dashboard's **Lesson campaigns** section can send one or several consecutive grammar lessons to active students' private chats. Choose a grade, an activity window, recipients, and either a specific lesson sequence or each student's next lessons. Preview each recipient's assignment and exclusions before confirming. Campaign materials are sent together, while exercises remain assigned and graded in order; students must finish the current campaign exercise before navigating to another lesson.

For each student, campaign assignments retain lesson order, delivery and task status, and a snapshot of the task definition used at send time. Submissions are checked against that assigned version, retries stay on the same task, and duplicate Telegram task-message updates are ignored. The student profile shows whether campaign tasks are waiting, in progress, retry-needed, completed, or affected by a delivery/check failure.

When a new sequential lesson is saved in the dashboard with its video and exercise ready, it is automatically queued for eligible WhatsApp and Telegram learners in the same grade who completed the preceding lessons. The automatic campaign only includes learners with activity in the previous 365 days and valid WhatsApp or Telegram private-chat eligibility. Editing an existing lesson, adding the first lesson to a grade, or saving a lesson without ready materials does not trigger a send.

Telegram campaigns can also be scheduled daily or weekly at a chosen Sudan-local time. Recurring runs use each student's then-current next lessons and activity eligibility; students with an unfinished exercise or unavailable materials are skipped for that run. Stop a recurring schedule from the dashboard to prevent future runs. If the Telegram agent was offline at a scheduled time, it queues one run when it reconnects and advances to the next future occurrence rather than replaying every missed run.

Telegram gender personalization uses local records only. Manually confirmed genders and explicit student self-descriptions can inform an exact normalized first-name match; conflicting records remain unidentified. Per-student manual settings take precedence, and names are not sent to an external service.

For sending Telegram announcements from a personal account, configure `TELEGRAM_CLIENT_API_ID` and `TELEGRAM_CLIENT_API_HASH`, then start the separate sender described below.

The Telegram announcements dashboard can queue the existing payment information message for opted-in learners with at least three completed lessons whose current payment status is unpaid or rejected. It tracks successful delivery once per payment period; the automatic lesson-five reminder remains a fallback when no reminder was delivered. Paid learners and claims pending review are excluded.

### Local Overview workbook

When the dashboard runs with local Telegram data, it writes `data/overview_statistics.xlsx` and refreshes it shortly after progress, lesson, gender-override, or account-broadcast data changes. It keeps one history row per day; a daily refresh remains as a fallback. In remote-dashboard mode, the workbook is maintained by the dashboard running alongside the Telegram data.

### WhatsApp analytics and cross-platform learners

The WhatsApp workspace reports active enrolled learners, lesson progress, recorded first-attempt exercise accuracy, response times, and manually verified paid labels. Message and reply trends are calculated from saved WhatsApp chat history; active-learner counts also use saved chat-activity timestamps. These metrics include enrolled learners only. Reply time is the interval from a student message to the next saved agent reply; it is not a delivery receipt or provider latency measure.

The dashboard saves aggregate WhatsApp snapshots at startup and once per day, and an admin refresh updates the current day's snapshot. Snapshots are kept in `data/dashboard_analytics.json` for up to 365 days per time zone. WhatsApp progress does not contain reliable historical lesson-completion timestamps, so historical learning totals start when snapshots are first captured and are not backfilled.

Cross-platform unique-learner totals merge records only when an admin explicitly links a WhatsApp learner to a Telegram learner in the WhatsApp workspace. Names and usernames are never used to guess identity; unlinked records count separately. Remove an incorrect link there to restore separate counts. Analytics also show when chat history and progress files were last updated, the agent heartbeat, and the time taken to calculate the current metrics.

### Google Sheets Overview history (optional)

The admin dashboard can mirror the local daily Overview Excel history to a Google spreadsheet with the same three tabs. To enable it:

1. Enable the Google Sheets API and Google Drive API in a Google Cloud project.
2. Create a service account and store its JSON key in the deployment's `GOOGLE_SERVICE_ACCOUNT_JSON` secret. Do not commit the key.
3. Optionally set `GOOGLE_SHEETS_SHARE_WITH` to your Google account email. The generated spreadsheet is shared with that account as a viewer.
4. Start the admin dashboard. It creates a spreadsheet, syncs the three tabs once a day, and shows the link and status in Overview.

The spreadsheet ID is saved in `data/overview_google_sheet.json`. If the deployment does not preserve `data/` between restarts, copy the spreadsheet ID from the Google Sheets URL into `GOOGLE_SHEETS_SPREADSHEET_ID` so the app keeps syncing the same spreadsheet.

## Run

Run commands from the repository root:

| Command | Purpose |
| --- | --- |
| `npm start` or `npm run whatsapp` | Start the WhatsApp agent |
| `npm run telegram` | Start the Telegram bot |
| `npm run telegram-broadcast` | Start the personal-account Telegram announcement sender |
| `npm run admin` | Start the local admin dashboard at `http://127.0.0.1:3001/` |
| `npm run web` | Start the web chat |
| `npm run chat` | Run the chat simulator |
| `npm test` | Run the project tests |

The WhatsApp agent uses a QR code to link its account on first startup. Keep the corresponding process running while that agent is in use. Telegram bot, Telegram personal-account sender, and dashboard are separate processes; start only the ones you need.

### Telegram summary exports

In the dashboard's Telegram summary report, use **Download weekly Excel (.xlsx)** for the formatted five-sheet workbook or **Download CSV** for the selected report period's flat export. The workbook includes cached formula results, daily and hourly breakdowns, learner/class summaries, and charts; it is generated from the same Telegram report data as the dashboard.

### Show phone Telegram data on the PC dashboard

The PC dashboard can use the Telegram agent's data and controls from a phone on the same Wi-Fi network. The dashboard stays open on the PC; run its API server on the phone alongside the Telegram bot so it can read and update the phone's local data.

1. Assign the phone a fixed/reserved Wi-Fi IP address, for example `192.168.1.50`. On the phone, generate a random bridge token with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
2. From the Termux home directory (outside the repository), create a self-signed TLS certificate whose subject alternative name is the phone's Wi-Fi IP. Replace the sample IP in this command:

   ```sh
   openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 365 -keyout admin-bridge.key -out admin-bridge.crt -subj "/CN=eShool-dashboard" -addext "subjectAltName=IP:192.168.1.50"
   ```

   Keep `admin-bridge.key` private. Copy only `admin-bridge.crt` to the PC, and store both files outside the repository.
3. In the phone's `.env`, set `ADMIN_HOST=0.0.0.0`, `ADMIN_PORT=3002`, `ADMIN_BRIDGE_TOKEN` to the generated token, and `ADMIN_TLS_KEY_FILE` / `ADMIN_TLS_CERT_FILE` to the phone's key/certificate paths. Start the dashboard server on the phone with `npm run admin` and leave it running alongside the Telegram bot.
4. In the PC's `.env`, set `ADMIN_REMOTE_URL=https://192.168.1.50:3002`, `ADMIN_REMOTE_TOKEN` to the same token, and `ADMIN_REMOTE_CA_FILE` to the copied `admin-bridge.crt` path. Start the dashboard on the PC with `npm run admin`, then open `http://127.0.0.1:3001/`.
5. Set up or enter the dashboard password in the PC browser. The password and dashboard data remain on the phone; the bridge token is used only by the PC server and is not sent to the browser.

The phone API requires both the bridge token and dashboard password. Keep the token and private key secret, use a trusted private Wi-Fi network, and do not forward port 3002 from your router or expose it to the internet. If the phone's Wi-Fi IP changes, update the certificate and both device configurations. With no bridge settings, the dashboard remains loopback-only as before.

### Private read-only dashboard access

The dashboard login card includes **Continue as a viewer**, which opens a read-only dashboard without a password. Anyone who can reach the dashboard address can use this option and view dashboard information, but cannot change records or send messages. Use it only on a trusted private network; do not expose the dashboard to the public internet.

The separate `/viewer` page still supports a password-protected viewer session. To set its password, sign in to the admin dashboard locally, then open `http://127.0.0.1:3001/viewer` in the same browser and create a viewer password. Share only that password with the viewer; it does not unlock the admin dashboard.

For private remote access, install and sign in to Tailscale on the dashboard computer and the viewer's device, then use Tailscale Serve to publish the local dashboard only inside your tailnet:

```powershell
tailscale serve --bg http://127.0.0.1:3001
```

Give the viewer the HTTPS address Tailscale reports, with `/viewer` appended. Do not use Tailscale Funnel or otherwise expose the admin dashboard to the public internet. Password-based viewer sessions can read dashboard data but cannot change records or send messages. To revoke the viewer password, stop the dashboard, remove `data/admin_viewer_auth.json`, restart it, and set a new password from the local admin session.

### Uploading large lesson videos

Lesson videos up to 300 MB upload directly. Larger files up to 1 GB are streamed to the dashboard host and automatically compressed to a Telegram-ready MP4 (targeting 47 MB) before being saved. The dashboard progress bar shows upload progress and then tracks the active compression pass. This requires Python 3, FFmpeg, and ffprobe on the machine running `npm run admin`. In Termux, install them with `pkg install python ffmpeg`. When the PC dashboard proxies uploads to the phone, install the tools on the phone. Compression needs temporary disk space for the original upload and may take several minutes; the original file on your computer is not modified.

### Grounding video-based exercises

For questions whose answers depend on a lesson video, paste a reviewed transcript, summary, or key facts into the lesson's **Video transcript / teacher-reviewed lesson notes** field. Add teacher notes for important visual details that are not spoken. The notes are saved with the lesson and used both to draft the answer key and to grade student responses; review and edit the generated answer key before publishing. The dashboard does not transcribe videos automatically, and lesson notes are sent to the configured AI service for drafting and grading. Answers the grader cannot confidently assess are kept pending, not marked wrong, and appear under **Needs teacher review** in student progress. A teacher can approve an uncertain answer there; the phone bot applies the decision and privately updates the student. Students can also send a clarification while an answer is pending.

## Project layout

```text
apps/
  whatsapp-agent/   WhatsApp entry point and WhatsApp-specific modules
public/             Admin dashboard interface
data/               Local runtime state and student data (not source-controlled)
media/              Lesson and broadcast media
lessons.json        Shared lesson curriculum
telegram_agent.js   Telegram bot entry point
admin_dashboard.js  Admin dashboard server
```

Shared services and configuration remain at the repository root because they are used by multiple agents or the dashboard. Start the WhatsApp app from the repository root so shared configuration and data paths resolve consistently.

See [apps/whatsapp-agent/README.md](./apps/whatsapp-agent/README.md) for details about the WhatsApp app folder.
