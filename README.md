# group9-communication-app
This is the landing page for the INST347 Group 9 Project


#Group 9 Communication Application
 Our team is developing one centralized collaboration platform. This allows users to have one location where users can interact one on one or in groups. Our application centralizes one location that allows for direct and group messaging, calendar information, scheduling and file sharing. This eliminates the need for users to have to pay for multiple different platforms allowing users to be more efficient. 


## Key Features
* **Direct & Group Messaging:** Real-time/channel-based conversations and workspace organization.
* **Calendar & Scheduling:** Shared event and schedule tracking.
* **File Sharing & Downloads:** Upload attachments to cloud storage and download files with their original filenames.
* **AI Summaries & Weekly Emails:** Gemini summarizes any channel or DM. Send it to yourself once, or every Friday, through Azure Communication Services.

## Tech Stack & Architecture
* **Frontend:** Web client in `frontend/`
* **Backend API:** Node.js service in `container-api/`
* **Database:** Azure Cosmos DB (`CommunicationAppDb`), with setup scripts in `scripts/cosmos-setup/`
* **Object Storage:** Azure Blob Storage for file attachments and time-limited read/download SAS links
* **Email Delivery:** Azure Communication Services + Email Communication Services
* **CI/CD:** Automated workflows in `.github/workflows/`

## Project Structure
* `container-api/` — Active backend API (`server.js` and related routes/logic)
* `frontend/` — Frontend application files
* `scripts/cosmos-setup/` — Cosmos DB initialization/setup scripts
* `docs/` — Project documentation and diagrams
* `api/` — Earlier/legacy API/function files
* `.github/workflows/` — CI/CD pipeline configuration

## Running the API locally

You need Node.js 20.6 or newer, the Azure CLI, and access to the `Group9-CommunicationApp` resource group.

**1. Install and create your `.env`**

```bash
cd container-api
npm ci
cp .env.example .env
```

`.env` is gitignored. Never commit it or paste its values anywhere.

**2. Fill in the Azure values**

Sign in with `az login`, then run this from `container-api/`. It writes the secrets straight into `.env` without printing them:

```bash
RG=Group9-CommunicationApp
APP=group9-commapp-api
COSMOS=$(az containerapp secret show -n $APP -g $RG --secret-name cosmos-conn --query value -o tsv)
BLOB=$(az containerapp secret show -n $APP -g $RG --secret-name blob-conn --query value -o tsv)
ACS=$(az communication list-key -n Group9-CommunicationServiceApp -g $RG --query primaryConnectionString -o tsv)
DOMAIN=$(az communication email domain show --email-service-name email-com-serv -n AzureManagedDomain -g $RG --query mailFromSenderDomain -o tsv)
sed -i.bak \
  -e "s|^COSMOS_CONNECTION_STRING=.*|COSMOS_CONNECTION_STRING=$COSMOS|" \
  -e "s|^BLOB_CONNECTION_STRING=.*|BLOB_CONNECTION_STRING=$BLOB|" \
  -e "s|^ACS_EMAIL_CONNECTION_STRING=.*|ACS_EMAIL_CONNECTION_STRING=$ACS|" \
  -e "s|^ACS_SENDER_ADDRESS=.*|ACS_SENDER_ADDRESS=DoNotReply@$DOMAIN|" \
  -e "s|^CRON_SECRET=.*|CRON_SECRET=$(openssl rand -hex 24)|" \
  .env && rm .env.bak
```

Then open `.env` and paste your own Gemini key after `GEMINI_API_KEY=` (free at https://aistudio.google.com/apikey).

**3. Start the API and the site**

```bash
# terminal 1, in container-api/
npm run dev          # API on http://localhost:3001

# terminal 2, in frontend/
node server.js       # site on http://localhost:8080
```

Open **http://localhost:8080/?api=http://localhost:3001**. The `?api=` part points the page at your local API. Without it the page uses the live Azure API. The override only works on localhost.

Local runs use the shared team Cosmos DB, so you see the same channels and messages as everyone else. Anything you post locally is real.

## Accounts, passwords and admins

* Sign in with your name and password. Accounts made before passwords existed sign in with a blank password once, then have to set one before the app opens.
* The lock icon next to **Sign out** changes your password.
* Every API request needs a session token. The API takes your identity from that token, so nobody can post as someone else by editing a request. DMs can only be read or posted to by their members.
* Passwords are hashed with scrypt. Cosmos stores only a hash of each session token (container `Sessions`, created automatically). Sessions last 30 days.

**Admins** are the account names listed in the `ADMIN_USERS` setting (comma-separated, for example `Devansh,Briana`). The Team Role field has nothing to do with it. Admins get a shield icon that opens **Manage users**:

* **Reset password** shows a one-time temporary password to give the person privately. They pick a new one the next time they sign in.
* **Sign out** ends all of that person's sessions right away.
* **Delete** removes the account and its sessions. Their messages stay.

Admins can also delete any message. Everyone else can delete only their own.

Set an admin's own password before adding their name to `ADMIN_USERS` on the live app. Until it has a password, anyone could claim that name.

## AI summaries and weekly emails

* **Summarize** (top right of any channel or DM) asks Gemini for a bullet summary of the last 7 days.
* **Email me this** in that popup emails the same summary through Azure Communication Services. Limits: 3 emails per address per hour and 10 per visitor per hour.
* Ticking **every Friday evening** saves a subscription (Cosmos container `Subscriptions`, created automatically). Every email has an unsubscribe link.
* The `Weekly summary emails` workflow (`.github/workflows/weekly-summary.yml`) runs Fridays at 23:00 UTC, which is 6 PM Eastern in winter and 7 PM in summer. It calls `POST /api/summary/weekly-run`. Nobody gets emailed twice in one week, and quiet channels are skipped.

To test the weekly run locally (it emails every subscriber whose last email was over 6 days ago; add `?force=1` to ignore that):

```bash
curl -X POST http://localhost:3001/api/summary/weekly-run -H "x-cron-secret: <CRON_SECRET from your .env>"
```

**Before this works in production**, the Container App needs these extra settings, and the repo needs one Actions secret:

| Where | Name | Value |
| --- | --- | --- |
| Container App `group9-commapp-api` | `GEMINI_API_KEY` | Team Gemini key |
| Container App | `ACS_EMAIL_CONNECTION_STRING` | From `Group9-CommunicationServiceApp` keys |
| Container App | `ACS_SENDER_ADDRESS` | `DoNotReply@<managed domain>` |
| Container App | `CRON_SECRET` | Long random string |
| Container App | `ADMIN_USERS` | Admin account names, e.g. `Devansh` |
| GitHub repo Actions secrets | `WEEKLY_SUMMARY_SECRET` | Same value as `CRON_SECRET` |

Scheduled workflows only run from `main`, so the Friday emails start once this is merged.

## Required Tools
- Microsoft Azure
- Microsoft Word
- GitHub
- Potentially VSCode

## Team Roles
Briana Bristow: Will be the technical writer. She will help to take the technical aspects from our project and translate it into clear documentation that meets the project guidelines. She will also help in any other roles of the project that needs attention.

Devansh Singh: Potential development worker.  He can work on the application logic and on our cloud compute service and connect it to the developer. He can help out with the other tech roles when integration work is needed.

Prithvi Giduturi: Potential tester. He can work on the user interface and test each feature before it’s deployed. He can also report bugs to the dev team and confirm when they’re fixed. He can also make sure all the data is organized while creating the final deliverable.

Ashwin Pugazendhi: Potential team lead. He can check in with the rest of the team, track deadlines, and speak with the instruction team on behalf of the group. He can also oversee the entire process to ensure it properly fits in with the criteria of the assignments that were given.

Malachi Edney: Development operations. He can set up Azure resources and handle deployments.


