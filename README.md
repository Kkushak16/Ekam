<div align="center">

# Ekam

**A real-time chat platform for direct messages, groups and friends.**

[Live demo](https://ekam-woad.vercel.app) · [Quick start](#quick-start) · [Architecture](#architecture) · [API](#api-reference)

![Node](https://img.shields.io/badge/Node.js-24+-339933?logo=node.js&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-Postgres-3FCF8E?logo=supabase&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Atlas-47A248?logo=mongodb&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.IO-4-010101?logo=socket.io)

</div>

---

## Demo video

[![Ekam demo video: click to play](docs/demo/Ekam_Demo.jpg)](docs/demo/Ekam_Demo.mp4)

A 56-second tour of the real Ekam interface, filmed with placeholder people: sign-in, live group chat, what the server actually stores for an encrypted message, group roles, friends and device security codes. [Watch the video](docs/demo/Ekam_Demo.mp4).

## Screenshots

| Welcome | Chat | Friends |
| :---: | :---: | :---: |
| ![Welcome screen](docs/screenshots/welcome.png) | ![Chat interface](docs/screenshots/chat.png) | ![Friends dashboard](docs/screenshots/friends.png) |

## Features

- **End-to-end encryption.** Direct and group messages are encrypted in the browser (ECDH P-256, HKDF-SHA-256, AES-256-GCM) before they are sent, so the server stores only ciphertext. Private keys never leave the device, and every device has a security code you can compare in person. The public Global Stream and file attachments are not end-to-end encrypted.
- **Real-time messaging.** Socket.IO in long-running mode, with Pusher and SSE when deployed serverless on Vercel.
- **Direct messages and groups.** Create groups, add or kick members, mute, promote, transfer ownership, leave.
- **Friends system.** Search users, send, accept and decline requests, favourite and mute friends.
- **Presence and typing indicators.** Online status and live "is typing…" state, backed by Redis.
- **Read receipts.** Delivery and read status per message.
- **Media uploads.** Files go to Cloudinary, with per-IP and per-user rate limits.
- **Push notifications.** Web Push (VAPID) delivered by a BullMQ worker.
- **Multiple sign-in methods.** Email and password, Google OAuth, and phone (Firebase), using JWT access and refresh tokens.
- **Row-Level Security.** Supabase RLS policies are covered by an adversarial test suite.
- **Message search** within a room.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React 18, TypeScript, Vite, Tailwind CSS 4, Zustand, TanStack Query and Virtual, Zod |
| Backend | Node.js, Express 5, Socket.IO (Redis adapter), `ws`, Zod |
| Relational data | Supabase (Postgres, Auth, RLS): users, rooms, memberships, message metadata |
| Message store | MongoDB Atlas: message bodies, ULID ids |
| Cache and queues | Upstash Redis (presence, typing, pub/sub), BullMQ |
| Services | Cloudinary (media), Pusher (serverless realtime), Firebase (phone auth), Web Push |
| Hosting | Vercel |

## Architecture

```
 React (Vite) ──HTTP/REST──►  Express API  ──►  Supabase (Postgres + RLS)
      │                         │    │
      └──Socket.IO / Pusher──►  │    └──►  MongoDB Atlas (messages)
                                │
                                ├──►  Redis (presence, typing, adapter)
                                ├──►  Cloudinary (uploads)
                                └──►  BullMQ ──► pushWorker ──► Web Push
```

### Message write flow

Every message is stored in both databases, and the two copies are linked:

1. The client emits `send_message` over the socket.
2. **MongoDB write.** The message is inserted and gets a **ULID** `_id`.
3. **Supabase write.** Metadata is inserted into `public.messages`, which generates a **UUID**.
4. **Link ids.** The MongoDB document is updated with `supabase_id = <UUID>`.
5. **Ack.** A delivery confirmation goes back to the sender and the message is broadcast to the room.

## Project structure

```
Ekam/
├── server.js              # Express API + Socket.IO server (entry point)
├── auth/                  # Auth router (/auth/*), JWT and refresh-token helpers
├── db/                    # Supabase, MongoDB, Redis clients and migrate script
├── services/              # Push notification service
├── workers/               # BullMQ push worker
├── supabase/migrations/   # Incremental SQL migrations
├── scripts/               # Utilities (VAPID keys, test users, socket tests)
├── seed.js                # Idempotent seed: users, rooms, messages, receipts
├── verify*.js             # Verification and RLS security test suites
├── frontend/              # React + Vite client
│   └── src/{api,components,pages,store,types}
└── vercel.json            # Build, rewrites and security headers
```

## Quick start

### Prerequisites

- Node.js 24+
- A [Supabase](https://supabase.com) project
- A [MongoDB Atlas](https://www.mongodb.com/atlas) cluster
- An [Upstash Redis](https://upstash.com) instance
- Optional: Cloudinary, Pusher, Firebase and Google OAuth credentials

### 1. Clone and install

```bash
git clone https://github.com/Kkushak16/Ekam.git
cd Ekam
npm install
npm install --prefix frontend
```

### 2. Configure environment variables

```bash
cp .env.example .env        # Windows: copy .env.example .env
```

**Backend (`.env`)**

| Variable | Purpose |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase API access. The service role key is server-only. |
| `SUPABASE_DB_PASSWORD` | Direct Postgres access, used for migrations |
| `MONGODB_URI` | MongoDB Atlas connection string |
| `REDIS_URL`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Redis for presence, typing and queues |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Token signing |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Media uploads |
| `PUSHER_APP_ID`, `PUSHER_KEY`, `PUSHER_SECRET`, `PUSHER_CLUSTER` | Realtime on Vercel |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Web Push. Generate them with `node scripts/generateVapidKeys.js`. |
| `FRONTEND_URL`, `PORT` | CORS origin and server port (default `3000`) |

**Frontend (`frontend/.env`)**

| Variable | Purpose |
| --- | --- |
| `VITE_API_URL`, `VITE_WS_URL` | Backend REST and socket URLs |
| `VITE_PUSHER_KEY`, `VITE_PUSHER_CLUSTER` | Pusher client |
| `VITE_FIREBASE_*` | Firebase phone auth config |

> [!WARNING]
> Never commit `.env` files that contain secrets. Only public `VITE_*` keys belong in `frontend/.env`.

### 3. Apply database migrations

Run each file in [`supabase/migrations/`](./supabase/migrations) **in filename order** in the Supabase SQL Editor:

| # | Migration |
| --- | --- |
| 1 | `20260622000000_init_schema.sql`: users, rooms, room_members |
| 2 | `20260622000001_add_messages.sql`: messages, message_status |
| 3 | `20260622000002_schema_improvements.sql` |
| 4 | `20260622000003_fix_rls_shadowing.sql` |
| 5 | `20260622000004_update_rooms_fk.sql` |
| 6 | `20260622000005_add_username_column.sql` |
| 7 | `20260630000000_add_activity_description.sql` |

> [!IMPORTANT]
> **Migration hygiene:** never edit a migration that has already been applied. Put every schema, index or policy change in a new SQL file.

### 4. Seed and verify

```bash
node seed.js      # idempotent upsert: test users, rooms, roles, messages, receipts
node verify.js    # table counts, synced metadata, RLS checks (incl. adversarial access)
```

You can also run the other suites: `verify_mongodb.js`, `verify_media.js` and `verify_presence.js`.

### 5. Run locally

```bash
npm run dev                  # backend on http://localhost:3000 (nodemon)
npm run dev --prefix frontend   # frontend on http://localhost:5173
```

The Vite dev server proxies API requests to the backend.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the backend with nodemon |
| `npm start` | Start the backend in production mode |
| `node workers/pushWorker.js` | Start the push notification worker |
| `npm run dev --prefix frontend` | Start the Vite dev server |
| `npm run build --prefix frontend` | Build the frontend to `frontend/dist` |
| `node scripts/generateVapidKeys.js` | Generate a Web Push key pair |
| `node scripts/createConfirmedUser.js` | Create a pre-confirmed test user |

## API reference

All `/api/*` routes need a valid access token.

<details>
<summary><b>Auth</b> (<code>/auth</code>)</summary>

| Method | Route | Description |
| --- | --- | --- |
| POST | `/auth/register` | Create an account |
| POST | `/auth/login` | Email and password login |
| POST | `/auth/google` | Google OAuth login |
| POST | `/auth/phone` | Firebase phone login |
| POST | `/auth/refresh` | Rotate the access token |
| POST | `/auth/logout` | Revoke the refresh token |
| GET | `/auth/me` | Current session user |

</details>

<details>
<summary><b>Users and friends</b></summary>

| Method | Route | Description |
| --- | --- | --- |
| GET | `/api/users/me` | Current profile |
| GET | `/api/users/search` | Search users |
| PUT | `/api/users/username` | Set the username |
| PUT | `/api/users/activity` | Update the activity status |
| GET / POST | `/api/friends` | List friends / send a request |
| GET | `/api/friends/requests` | Pending requests |
| POST | `/api/friends/accept` · `/decline` | Respond to a request |
| DELETE | `/api/friends/:friendId` | Remove a friend |
| PUT | `/api/friends/:friendId/favorite` · `/mute` | Toggle favourite or mute |

</details>

<details>
<summary><b>Rooms and messages</b></summary>

| Method | Route | Description |
| --- | --- | --- |
| GET / POST | `/api/rooms/groups` | List / create groups |
| POST | `/api/rooms/dm` | Open or create a DM |
| GET | `/api/rooms/:roomId` | Room details |
| GET / POST | `/api/rooms/:roomId/members` | List / add members |
| POST | `/api/rooms/:roomId/{leave,kick,mute,promote,transfer-ownership}` | Moderation |
| GET | `/api/rooms/:roomId/search` | Search messages |
| GET | `/messages` | Message history |
| POST | `/api/messages` | Send a message (REST and Pusher path) |
| POST | `/api/messages/read` | Mark messages as read |
| POST | `/api/upload` | Upload media (rate limited) |
| GET | `/api/sse/room/:roomId` | Server-sent events stream |
| GET | `/health` | Health check |

</details>

<details>
<summary><b>Socket.IO events</b></summary>

| Event | Direction | Description |
| --- | --- | --- |
| `join_room` | client → server | Subscribe to a room |
| `send_message` | client → server | Send a message (with ack) |
| `typing` | client → server | Typing indicator |
| `mark_read` | client → server | Read receipts |

</details>

## Authentication setup

### Google OAuth

1. In **Google Cloud Console**, go to **APIs & Services**, then **Credentials**, and create an **OAuth Client ID** of type *Web application*.
2. Set the authorized redirect URI to the callback URL shown in your Supabase dashboard.
3. Paste the Client ID and Client Secret into the **Google** provider settings under Supabase **Auth**.

### Phone (Firebase)

Create a Firebase project, enable **Phone** sign-in, and copy the web config into the `VITE_FIREBASE_*` variables.

## Deployment (Vercel)

[`vercel.json`](./vercel.json) builds the frontend into `frontend/dist`, rewrites every route to the SPA, and sets security headers (CSP, HSTS, `X-Frame-Options: DENY` and others). When `VERCEL` is set, the server exports the Express app and doesn't call `listen()`. Realtime then goes through Pusher and SSE instead of persistent sockets.

Add all backend environment variables under **Project Settings → Environment Variables** in Vercel.

## Local Supabase (optional)

With Docker and the Supabase CLI installed:

```bash
npx supabase start       # start local stack
npx supabase db reset    # re-apply all migrations and wipe data
```

`supabase/seed.sql` is a stub on purpose. Auth users have to be created through the Admin API, so seeding is done by `seed.js`.
