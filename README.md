# group9-communication-app
This is the landing page for the INST347 Group 9 Project


#Group 9 Communication Application
 Our team is developing one centralized collaboration platform. This allows users to have one location where users can interact one on one or in groups. Our application centralizes one location that allows for direct and group messaging, calendar information, scheduling and file sharing. This eliminates the need for users to have to pay for multiple different platforms allowing users to be more efficient. 


## Key Features
* **Direct & Group Messaging:** Real-time/channel-based conversations and workspace organization.
* **Calendar & Scheduling:** Shared event and schedule tracking.
* **File Sharing & Downloads:** Upload attachments to cloud storage and download files with their original filenames.
* **Weekly Summary Emails:** Automated digest emails sent via Azure Communication Services.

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

## Local Setup & Environment Variables
1. Clone the repository and install dependencies in the relevant project folder(s):
   ```bash
   npm install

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


