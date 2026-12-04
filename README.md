# IntellMeet AI

[![CI](https://github.com/Medhanshug99/intellmeet-v1/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Medhanshug99/intellmeet-v1/actions/workflows/ci.yml)

**Live Demo:** [https://intellmeet-v2-nu.vercel.app](https://intellmeet-v2-nu.vercel.app)

## What is IntellMeet AI?

Meetings create decisions. Most tools stop there. IntellMeet continues.

It is a real-time enterprise collaboration platform built around one premise: the gap between a meeting ending and work actually starting should not exist. The platform handles live video, captures the transcript, extracts decisions and action items using AI, and lands all of it directly into a team workspace where tasks can be tracked to completion — without switching tools.

---

## The Problem it Solves

Most teams have this problem. A meeting ends, people go back to Slack, someone pastes rough notes, action items get buried, and three days later a manager is asking who was supposed to do what. The follow-up work that should start immediately starts late, if at all.

The fragmentation is the root cause. Video lives in one place, notes in another, tasks in a third. Context gets copied across systems manually and degrades at every step.

IntellMeet collapses the loop: **Meet → Transcript → AI Summary → Action Items → Task Board**. No copying, no manual write-ups, no lost decisions.

---

## How It Works

After a meeting ends, the platform's AI pipeline processes the full transcript and generates a structured output:

- **Overview** — a 2-3 sentence summary of what the meeting was about
- **Key Decisions** — what was actually decided, in bullet form
- **Blockers** — issues raised that need to be resolved
- **Action Items** — tasks with suggested owners pulled directly from the conversation

The host reviews the draft, makes any corrections, and publishes it. From that point, the summary and tasks are visible to every workspace member. The meeting becomes a traceable, searchable work artifact instead of a memory.

During the meeting, a live side panel gives participants a persistent chat, a participant list, and IntellBot — an in-room AI assistant that can answer questions about what has been said so far without interrupting the session.

---

## Feature Overview

**Authentication**
- Email OTP (one-time password) and password-based login
- JWT access tokens (15-minute expiry) with rotating refresh tokens (7 days)
- OTP rate limiting: 5 failed attempts triggers a 15-minute lockout per email
- Role-based access control enforced at the middleware layer — Guest, Member, Host, Admin

**Workspaces**
- Each workspace is an isolated environment with its own members, meetings, and task board
- Users can belong to multiple workspaces
- Hosts manage participants; Admins manage workspace membership and roles

**Video and Audio**
- HD, low-latency video and audio via WebRTC, using LiveKit's SFU architecture
- SFU (Selective Forwarding Unit) means streams scale linearly — no mesh overhead
- Screen share, microphone, and camera controls with single-click toggling
- Host controls: mute all, remove participant
- Pre-join lobby for camera and mic check before entering a room
- One-click invite link generation from the Participants panel

**AI Pipeline**
- Transcript tied to a workspace and meeting ID for full auditability
- Llama 3 (via Groq) generates structured JSON output: overview, decisions, blockers, tasks
- Retry queue with exponential backoff — if the AI call fails, it retries without blocking the API
- Fallback: if the AI pipeline is unavailable, the system skips summarization gracefully and logs the failure. The meeting continues unaffected.
- Summaries stay in Draft state until the Host reviews and publishes them
- Non-host members see "Summary is under review" until it is published

**Task Management**
- AI-extracted action items become tasks with assignees on the workspace board
- Task status: To Do → In Progress → Done
- Tasks track their source meeting for traceability
- AI-sourced and manually-created tasks are both supported

**Security**
- All API routes protected by JWT middleware
- RBAC enforced server-side — role checks are not trust-the-frontend
- Helmet.js for HTTP security headers (XSS protection, HSTS, Content-Security-Policy)
- CORS restricted to known frontend origins
- WebSocket connections require a valid JWT on handshake

---

## Stack

| Layer | Technology |
|-------|------------|
| Frontend | React 19, Vite, Tailwind CSS, Zustand, Framer Motion |
| Backend | Node.js, Express, MongoDB (Mongoose), Socket.io |
| Video / WebRTC | LiveKit Cloud (SFU) |
| AI | Groq API — Llama 3-70b (meeting analysis), Llama 3-8b (live bot) |
| Auth | JWT, bcrypt, custom OTP via Resend / Nodemailer |
| Background Jobs | BullMQ (Redis queue) — graceful fallback to sync if Redis is absent |

---

## Running Locally

### Prerequisites
- Node.js v18 or later
- MongoDB connection string (Atlas free tier works)
- LiveKit Cloud credentials
- Groq API key (free, no credit card required)
- SMTP credentials or Resend API key for OTP email delivery

### Backend

```bash
cd backend
npm install
```

Create a `.env` in the `backend/` directory with the following:

```env
PORT=5005
NODE_ENV=development
MONGO_URI=your_mongodb_connection_string

JWT_ACCESS_SECRET=any_long_random_string
JWT_REFRESH_SECRET=another_long_random_string

# Optional: if omitted, AI runs synchronously
REDIS_URL=redis://localhost:6379

LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_livekit_api_key
LIVEKIT_API_SECRET=your_livekit_api_secret

OPENAI_API_KEY=your_groq_api_key
# Run client.models.list() with your own key to see which models you can use. Availability changes.
GROQ_MODEL=openai/gpt-oss-120b

GOOGLE_SCRIPT_URL=https://script.google.com/macros/s/your-script-id/exec

RAZORPAY_KEY_ID=your_razorpay_key_id
RAZORPAY_KEY_SECRET=your_razorpay_key_secret

CORS_ORIGIN=http://localhost:3005
```

```bash
npm run dev
```

### Frontend

```bash
cd frontend
npm install
```

Create a `.env` in the `frontend/` directory:

```env
VITE_API_URL=http://localhost:5005/api/v1
VITE_LIVEKIT_URL=wss://your-project.livekit.cloud
```

```bash
npm run dev
```

App runs at `http://localhost:3005`.

---

## Architecture

Business logic lives entirely in the service layer. Controllers handle request/response; services own the logic. Middleware handles auth validation and request validation before any handler is reached. This separation makes each layer independently testable and replaceable.

AI processing is async by design. When a meeting ends, the transcript is queued via BullMQ and processed in the background. The API responds immediately. If Redis is not available (e.g., local dev without Docker), the system falls back to synchronous processing — no configuration change required.

WebSocket events (chat, participant presence, signaling) run through Socket.io on the main server. Media streams (video and audio) are offloaded entirely to LiveKit's infrastructure and never touch the application server.

Performance targets from the original specification:
- API response time: under 200ms at p95 for non-AI endpoints
- WebSocket latency: under 100ms for chat and presence events
- AI summary generation: under 2 minutes for a 60-minute meeting
- Video join time: under 3 seconds from "Join Now" to first frame

---

## Auth Design

- **Token Storage**: Access tokens are short-lived (15m) JWTs kept in client memory. Refresh tokens (7d) are issued in `httpOnly`, `sameSite=lax`, `path=/api/v1/auth` cookies (`secure: true` in production) with `jti` and `familyId` claims. MongoDB stores only SHA-256 hashes in the `RefreshToken` collection (`userId`, `jti`, `familyId`, `tokenHash`, `expiresAt` with TTL index, `revokedAt`, `replacedByJti`, `userAgent`, `ip`) — never raw tokens. Redis remains optional.
- **Atomic Rotation**: `POST /api/v1/auth/refresh` atomically claims and revokes the presented token via `findOneAndUpdate` (`revokedAt: null`), records `replacedByJti`, and issues a new token in the same `familyId` so concurrent requests cannot both rotate the same token.
- **Reuse Detection & Grace Window**: Presenting a revoked token outside a **10-second grace window** (or on an already-revoked family) revokes the entire `familyId`, clears the cookie, logs a security event (without token values), and returns `401`. Within the 10-second grace window after rotation, if the replacement token is still active, a legitimate double request from the frontend receives a fresh access token without revoking the session.
- **Logout & OTP Hashing**: `POST /api/v1/auth/logout` revokes the current token family; `POST /api/v1/auth/logout-all` revokes all active families for the user. OTP codes are stored as HMAC-SHA256 digests, verified with `crypto.timingSafeEqual`, and deleted upon successful verification.

---

## RBAC & Route Policy

IntellMeet uses a 4-tier access model combining **global roles** (`User.role`), **per-resource roles** (meeting `hostId` / workspace `memberIds`), and **guest link access**:

| Tier | Scope | How Assigned | Access Summary |
|---|---|---|---|
| `GUEST` | Unauthenticated or non-member | No JWT, or authenticated user outside workspace | View meeting by link, join by link, request admission, fetch LiveKit join token |
| `MEMBER` | Global (`User.role`) / Per-resource (`Workspace.memberIds`) | Default user role; invited/added to workspace | Create/read workspaces, create meetings & tasks in own workspaces, manage own profile & payments |
| `HOST` | Per-resource (`Meeting.hostId`) | Creator of a specific meeting | Update/delete meeting, trigger `process-ai`, update summary, run host socket controls (`mute-all`, `approve-participant`, `reject-participant`) |
| `ADMIN` | Global (`User.role`) | Explicitly assigned `'ADMIN'` | System-wide override across workspace, meeting, task, and socket host controls |

> **Note on `PRO`:** `User.role` enum retains `'PRO'` (`['MEMBER', 'HOST', 'ADMIN', 'PRO']`) for existing billing records written by Razorpay verification, but `PRO` is a subscription tier rather than an access-control role (`normalizeAccessRole('PRO')` evaluates as `MEMBER`).

### Route Policy

| Method & Path | Middleware | Policy |
|---|---|---|
| `POST /api/v1/auth/register`, `login`, `send-otp`, `verify-otp`, `resend-otp`, `refresh`, `logout`, `GET check-email` | Rate limiters / validators | Public (auth & session lifecycle) |
| `GET /api/v1/auth/me`, `POST /api/v1/auth/logout-all` | `requireAuth` | Authenticated user |
| `GET / PATCH / DELETE /api/v1/users/me` | `requireAuth` | Authenticated self |
| `POST /api/v1/workspaces` | `requireAuth`, `requireRole(MEMBER, HOST, ADMIN)` | Authenticated user |
| `GET /api/v1/workspaces` | `requireAuth` | Authenticated user's workspaces |
| `GET /api/v1/workspaces/:id`, `GET /:id/analytics` | `requireAuth`, `requireWorkspaceMember('id')` | Workspace member or `ADMIN` |
| `POST /api/v1/workspaces/:id/invites` | `requireAuth`, `requireWorkspaceMember('id')` | Workspace member (owner enforced in service) |
| `POST / GET /api/v1/meetings` | `requireAuth`, `requireWorkspaceMember(...)` | Workspace member or `ADMIN` |
| `GET /api/v1/meetings/:id`, `POST /:id/join`, `GET /:id/token` | `optionalAuth` | Guest-capable (link access) |
| `POST /api/v1/meetings/:id/leave` | `requireAuth` | Authenticated participant |
| `PATCH / DELETE /api/v1/meetings/:id`, `POST /:id/process-ai`, `PATCH /:id/summary` | `requireAuth`, `requireMeetingHost('id')` | Meeting `HOST` or `ADMIN` |
| `GET /api/v1/meetings/:id/summary` | `requireAuth` | Authenticated user |
| `POST / GET /api/v1/tasks` | `requireAuth`, `requireWorkspaceMember(...)` | Workspace member or `ADMIN` |
| `PATCH / DELETE /api/v1/tasks/:id` | `requireAuth`, `requireTaskWorkspaceMember('id')` | Workspace member or `ADMIN` |
| `POST /api/v1/payments/create-order`, `POST /verify` | `requireAuth` | Authenticated user |

---

## Testing

Backend tests run with Node's built-in test runner (`node --test`) and `mongodb-memory-server` — no Atlas database, Redis, LiveKit, or Groq API key is required.

```bash
cd backend
npm test        # Unit & integration tests (auth, RBAC, chunker, error classification, empty-transcript guard)
npm run test:smoke  # Socket.IO room admission, host-only enforcement, disconnect cleanup, and rejoin
npm run lint    # ESLint check
```

Frontend checks:

```bash
cd frontend
npm run lint
npm run build
```

---

## Deployment

The backend requires persistent WebSocket connections, so serverless hosting (Vercel, Netlify Functions) does not work for it.

Recommended free setup with no sleep limits:
- **Backend**: Koyeb free eco instance — always-on, supports WebSockets
- **Frontend**: Vercel — static hosting with global CDN

After deploying both, set `CORS_ORIGIN` in the backend environment to the exact Vercel URL.
