# NUVIA

**Customer feedback for Arabic and English teams**

NUVIA helps teams collect feedback across business locations. Publish a survey, share a link or QR code for each branch, and review responses in a shared workspace. Each response stays linked to the branch and the exact survey version the customer saw, even after you revise the questions.

[Quick start](#quick-start) · [First survey](#collect-your-first-response) · [Architecture](#architecture) · [Documentation](docs/README.md) · [Arabic setup guide](docs/getting-started-ar.md)

![NUVIA dashboard preview with sample feedback and response metrics](docs/ui/frontend/en-dashboard.png)

_Illustrative data. Browse the [English and Arabic screenshot gallery](docs/ui/frontend/README.md) for desktop and mobile views._

## What you can do

- **Manage access.** Organize businesses and branches, invite teammates, and assign Owner, Manager, or Viewer permissions.
- **Collect responses.** Start from a template or write your own questions. Publish a version and accept anonymous submissions through branch-specific links.
- **Review feedback.** Filter saved responses, inspect individual answers, and export the filtered results to CSV.
- **Report on results.** Track response counts and save report snapshots. Sentiment and aspect analysis require a [configured AI provider](#optional-ai-service).

## Quick start

Install [Git](https://git-scm.com/downloads), [Node.js](https://nodejs.org/en/download) **22.13.0 or later**, and **pnpm 11.25.0**. If you need pnpm, run `npm install --global pnpm@11.25.0`.

```sh
git clone https://github.com/mosv7/NUVIA-Clone.git
cd NUVIA-Clone
pnpm install --frozen-lockfile
```

Run the remaining commands from the repository root. Choose one way to start the app.

| Goal                                   | Requirements                         | Start here                                                                                     |
| -------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Explore the interface with sample data | Web dependencies only                | Run `pnpm dev:web` and open the [dashboard preview](http://127.0.0.1:5173/preview/#/dashboard) |
| Collect and save responses             | MongoDB Atlas or a local replica set | [Local development](#local-development)                                                        |
| Run the app with an isolated database  | Docker with Compose                  | [Docker Compose](#docker-compose)                                                              |

### Local development

Run `pnpm setup:local` to create a root `.env` file. Setup preserves an existing file. **Keep the generated `MAIL_ENCRYPTION_KEY`** when editing your settings. Use [.env.example](.env.example) as a reference.

For Atlas, create a database user, allow your development IP, and replace the placeholders below. URL-encode special characters in the password.

```dotenv
MONGODB_URI=mongodb+srv://YOUR_DB_USER:YOUR_URL_ENCODED_PASSWORD@YOUR_CLUSTER_HOST/
MONGODB_DATABASE=nuvia_clone
APP_ORIGIN=http://127.0.0.1:5173
MAIL_MODE=file
```

For an existing local replica set named `rs0`, use `MONGODB_URI=mongodb://127.0.0.1:27017/?replicaSet=rs0` instead. A standalone MongoDB server cannot run the transactions NUVIA requires.

```sh
pnpm db:check
pnpm db:setup
pnpm dev
```

The first command checks connectivity without writing data. The second creates indexes and schema metadata while preserving existing indexes. The last starts the web app, API, and mail worker together.

Open [NUVIA](http://127.0.0.1:5173/) and check [API readiness](http://127.0.0.1:3001/api/v1/health/ready) if needed. Use the exact origin configured in `APP_ORIGIN`, including the hostname and port. Press `Ctrl+C` to stop the group.

### Docker Compose

With Docker running, start the web app, API, mail worker, and a local MongoDB replica set.

```sh
pnpm setup:local
docker compose up --build -d
docker compose ps
```

Open [NUVIA](http://127.0.0.1:5173/). Compose uses its own `nuvia_development` database in the `mongo-data` volume. Accounts and responses in Atlas stay separate.

To include the AI service, run `pnpm setup:models` followed by `docker compose --profile ai up --build -d`. Stop the stack with `docker compose --profile ai down`. Adding `--volumes` deletes the local database. See the [container guide](infra/README.md) for development settings.

## Collect your first response

1. [Create an account](http://127.0.0.1:5173/#/signup). There are no default credentials.
2. With `MAIL_MODE=file`, find the verification message for your email address in `.local/mail/`. Open the complete URL in the JSON message’s `text` field. The mail worker writes these files locally, so you won’t receive an email in your inbox.
3. Sign in and set up your business and primary branch.
4. In **Surveys**, add a question, select a branch, and publish. Open the public link in a private browser window and submit an answer.
5. Return to **Feedback** to inspect the response. Check the updated count in **Overview**, then export the response to CSV or save a report snapshot.

Keep verification and [password reset](http://127.0.0.1:5173/#/forgot) links private. They expire after a limited time and work only once.

## Optional AI service

The core workflow above runs without Python. For local AI development, install [Python](https://www.python.org/downloads/) **3.11 or later** and [uv](https://docs.astral.sh/uv/getting-started/installation/) **0.12.15**. Stop `pnpm dev` before starting the full group.

```sh
uv sync --project apps/ai-service --locked
pnpm setup:models
pnpm dev:full
```

On Windows, after configuring MongoDB and installing the prerequisites, run [START-FULL.cmd](START-FULL.cmd) to install locked dependencies, prepare private settings, check MongoDB, and start all four services. [START-LAPTOP.cmd](START-LAPTOP.cmd) calls the same launcher.

The [AI health endpoint](http://127.0.0.1:8000/api/v1/health/live) confirms that the service is running. Check individual capabilities before relying on their results.

- **Built-in processing** detects language, normalizes Arabic text, and identifies sentence boundaries.
- **Local models** are the default. Install [compatible model packages](apps/ai-service/docs/model-packages.md) under `.local/models/`. The repository ships without trained weights. Missing capabilities remain unavailable.
- **Gemini** requires explicit provider selection and a private API key. Review what data leaves your environment before enabling it. See the [AI service guide](apps/ai-service/README.md) and [Gemini setup in Arabic](docs/development/gemini-ar.md).

## Architecture

The browser calls the Node.js API through the same origin. Node authorizes requests, manages analysis jobs, and saves results in MongoDB. The internal Python service receives authenticated tasks and returns results to Node.

| Component                              | Responsibility                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Web](apps/web/)                       | React and Vite interface with English and Arabic layouts, including right-to-left navigation |
| [API](apps/api/)                       | Express routes, sessions, branch permissions, Mongoose transactions, and mail delivery       |
| [AI service](apps/ai-service/)         | FastAPI tasks, provider adapters, and capability checks                                      |
| [Shared types](packages/shared-types/) | Public API constants and type declarations                                                   |
| [Infrastructure](infra/)               | Development containers, replica set initialization, and nginx routing                        |
| [End-to-end tests](tests/e2e/)         | Browser workflows and service integration checks                                             |

See the [architecture overview](docs/architecture/architecture.md), [API reference](docs/api/README.md), [MongoDB models](docs/architecture/mongodb-models.md), and [module boundaries](docs/development/module-boundaries.md).

## Configuration and troubleshooting

Development settings take precedence in this order — process environment, root `.env`, then `.local/config/atlas-credentials.env`. Production reads the process environment only. Keep secrets out of Git and browser-visible `VITE_` variables.

| Symptom                                | What to check                                                                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| MongoDB connection fails               | Verify the database user, encoded password, network access, and replica set configuration.                                             |
| A port is busy                         | Stop the previous development group or Compose stack. The web app uses 5173, the API uses 3001, and the optional AI service uses 8000. |
| Saving fails with an origin error      | Match `APP_ORIGIN` exactly. Browsers treat `localhost` and `127.0.0.1` as different hosts.                                             |
| No verification message appears        | Confirm the mail worker is running and check the recipient and message type in `.local/mail/`.                                         |
| Responses appear to be missing         | Check the selected business, branch filters, and database. Preview pages use sample data.                                              |
| `WORKSPACE_MIGRATION_REQUIRED` appears | Follow the [multi-workspace migration guide](docs/api/multi-workspace.md). Review the dry run and backup before applying changes.      |

Real email delivery requires SMTP configuration. [Google sign-in and Stripe billing](docs/development/external-integrations.md) require separate provider setup and live verification. The [implementation matrix](docs/product/implementation-matrix.md) documents feature limits and outstanding validation.

## Development checks

```sh
pnpm format:check
pnpm lint
pnpm test
pnpm build
pnpm test:backend:unit
pnpm test:e2e:accounts
pnpm test:e2e:product:browser
```

Integration tests use synthetic accounts and isolated MongoDB replica sets. The first run may download MongoDB. For browser tests, use Edge, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE`, or run `pnpm exec playwright install chromium`.

For AI changes, prepare the Python environment and run `pnpm test:ai` and `pnpm test:e2e:models`. Fixture tests verify service contracts. Model accuracy and production readiness require separate evaluation.

Read the [developer guide](docs/development/monorepo.md) and [repository guidelines](AGENTS.md) before contributing. This repository is the active NUVIA codebase. No open-source license has been selected.
