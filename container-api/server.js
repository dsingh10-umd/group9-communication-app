
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const crypto = require("crypto");
const { sendWeeklySummaryEmail } = require("./weeklySummary");
const { CosmosClient } = require("@azure/cosmos");
const {
  BlobServiceClient,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  BlobSASPermissions,
} = require("@azure/storage-blob");

const app = express();
// Container Apps puts one proxy in front of us; trust it so req.ip is the visitor's IP.
app.set("trust proxy", 1);
const upload = multer({ storage: multer.memoryStorage() });
const PORT = process.env.PORT || 8080;

app.use(cors());
app.use(express.json());

// Cosmos DB setup
const cosmosClient = new CosmosClient(process.env.COSMOS_CONNECTION_STRING);
const db = cosmosClient.database("CommunicationAppDb");
const messagesContainer = db.container("Messages");
const eventsContainer = db.container("Events");
const channelsContainer = db.container("Channels");
const usersContainer = db.container("Users");
const workspacesContainer = db.container("Workspaces");

// The original team workspace. members: null means everyone can see it.
const DEFAULT_WORKSPACE = { id: "group9", name: "Group 9", members: null };
const DEFAULT_CHANNELS = [
  { id: "general", name: "general", topic: "Team-wide chat for Group 9" },
  { id: "announcements", name: "announcements", topic: "Deadlines, submissions and big updates" },
  { id: "dev-ops", name: "dev-ops", topic: "Azure, pipelines and deploys" },
];

const userKey = (name) => String(name || "").trim().toLowerCase();
const slugify = (name) => String(name || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "");
// Channels made before workspaces existed belong to Group 9.
const workspaceOf = (channel) => channel.workspaceId || DEFAULT_WORKSPACE.id;
const cleanMembers = (list) =>
  [...new Map((list || []).map((m) => String(m).trim()).filter(Boolean).map((m) => [userKey(m), m])).values()];

async function deleteChannelAndMessages(id) {
  await channelsContainer.item(id, id).delete().catch(() => {});
  const { resources: msgs } = await messagesContainer.items
    .query({ query: "SELECT c.id, c.blobName FROM c WHERE c.channelId = @id", parameters: [{ name: "@id", value: id }] })
    .fetchAll();
  await Promise.all(
    msgs.map(async (m) => {
      await messagesContainer.item(m.id, m.id).delete().catch(() => {});
      if (m.blobName) await blobContainerClient.deleteBlob(m.blobName).catch(() => {});
    })
  );
}

// Blob Storage + SAS setup
const blobConnStr = process.env.BLOB_CONNECTION_STRING;
const containerName = process.env.BLOB_CONTAINER_NAME || "uploads";
const accountName = blobConnStr.match(/AccountName=([^;]+)/)[1];
const accountKey = blobConnStr.match(/AccountKey=([^;]+)/)[1];
const sharedKeyCredential = new StorageSharedKeyCredential(accountName, accountKey);
const blobServiceClient = BlobServiceClient.fromConnectionString(blobConnStr);
const blobContainerClient = blobServiceClient.getContainerClient(containerName);

function getReadSasUrl(blobName, downloadFileName = null) {
  if (!blobName) return null;
  const expiresOn = new Date(Date.now() + 60 * 60 * 1000);
  const sasOptions = {
    containerName,
    blobName,
    permissions: BlobSASPermissions.parse("r"),
    expiresOn,
  };

  if (downloadFileName) {
    const safeDownloadName = String(downloadFileName).replace(/["\r\n]/g, "_");
    sasOptions.contentDisposition = `attachment; filename="${safeDownloadName}"`;
  }

  const sasToken = generateBlobSASQueryParameters(
    sasOptions,
    sharedKeyCredential
  ).toString();

  return `${blobContainerClient.getBlockBlobClient(blobName).url}?${sasToken}`;
}

// Keep Gemini requests small. One giant pasted message would otherwise blow
// through the per-minute token quota (free tier: 250k input tokens/min).
const MAX_CHARS_PER_MESSAGE = 1000;
const MAX_CHARS_TOTAL = 30000;

async function summarizeMessagesWithGemini(messages = []) {
  const lines = messages
    .slice(-100)
    .map((msg) => {
      const sender = String(msg.senderName || msg.senderId || msg.userId || "Unknown").slice(0, 50);
      const time = msg.createdAt || msg.timestamp || "";
      let text = String(msg.content || msg.text || msg.message || "").trim();
      if (!text && msg.fileName) text = `(shared a file: ${msg.fileName})`;
      if (text.length > MAX_CHARS_PER_MESSAGE) text = text.slice(0, MAX_CHARS_PER_MESSAGE) + " …(truncated)";
      return text ? `[${time}] ${sender}: ${text}` : null;
    })
    .filter(Boolean);

  // Walk back from the newest message until the budget runs out.
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0 && used + lines[i].length <= MAX_CHARS_TOTAL; i--) {
    kept.unshift(lines[i]);
    used += lines[i].length + 1;
  }
  const formatted = kept.join("\n");

  if (!formatted) {
    return "No recent messages were sent in this period.";
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set.");
  }

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text:
                  "Summarize these chat messages in at most 6 short bullet points covering key topics, decisions and action items. " +
                  "Start every bullet with \"- \" and you may bold a short label like **Deadline:**. No headings, no intro sentence. " +
                  "Do not invent facts not in the messages:\n\n" +
                  formatted,
              },
            ],
          },
        ],
      }),
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return (
    data.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join("")
      .trim() || "Unable to generate a message summary."
  );
}

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", service: "azure-container-apps" });
});




// ---------- Accounts and sessions ----------
// User doc:    { id: userKey(name), userId, role, lastSeen, passwordHash?, passwordSetAt? }
// Session doc: { id: sha256(token), userKey, userId, role, createdAt, expiresAt }
// Accounts made before passwords existed can sign in with just their name once,
// and the app makes them set a password before going any further.

const SESSION_DAYS = 30;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 200;

let sessionsContainer = null;
async function sessions() {
  if (!sessionsContainer) {
    const { container } = await db.containers.createIfNotExists({ id: "Sessions", partitionKey: { paths: ["/id"] } });
    sessionsContainer = container;
  }
  return sessionsContainer;
}

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");

// scrypt is built into Node and deliberately slow, which makes guessing expensive.
// Stored as "scrypt$<salt>$<hash>" so the format can change later.
function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, (err, key) =>
      err ? reject(err) : resolve(`scrypt$${salt.toString("base64")}$${key.toString("base64")}`)
    );
  });
}
function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const [scheme, saltB64, hashB64] = String(stored || "").split("$");
    if (scheme !== "scrypt" || !saltB64 || !hashB64) return resolve(false);
    const expected = Buffer.from(hashB64, "base64");
    crypto.scrypt(password, Buffer.from(saltB64, "base64"), expected.length, (err, key) =>
      resolve(!err && crypto.timingSafeEqual(key, expected))
    );
  });
}

async function readUser(name) {
  const id = userKey(name);
  const { resource } = await usersContainer.item(id, id).read().catch(() => ({}));
  return resource || null;
}

async function createSession(user) {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  await (await sessions()).items.create({
    id: sha256(token),
    userKey: userKey(user.userId),
    userId: user.userId,
    role: user.role || "Member",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString(),
  });
  return token;
}

// Short in-memory cache so every request doesn't cost a Cosmos read.
const sessionCache = new Map(); // sha256(token) -> { at, session }
const SESSION_CACHE_MS = 60 * 1000;

async function sessionFromRequest(req) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(req.get("authorization") || "");
  if (!match) return null;
  const id = sha256(match[1]);
  const cached = sessionCache.get(id);
  let session = cached && Date.now() - cached.at < SESSION_CACHE_MS ? cached.session : undefined;
  if (session === undefined) {
    const { resource } = await (await sessions()).item(id, id).read().catch(() => ({}));
    session = resource || null;
    sessionCache.set(id, { at: Date.now(), session });
  }
  if (!session || Date.parse(session.expiresAt) < Date.now()) return null;
  return session;
}

// Routes anyone can call. Everything else needs a valid session.
const PUBLIC_ROUTES = new Set([
  "GET /api/health",
  "POST /api/auth/login",
  "GET /api/unsubscribe",           // the link in emails, protected by its own token
  "POST /api/summary/weekly-run",   // the Friday workflow, protected by CRON_SECRET
]);

app.use("/api", async (req, res, next) => {
  if (req.method === "OPTIONS" || PUBLIC_ROUTES.has(`${req.method} ${req.baseUrl}${req.path}`)) return next();
  try {
    const session = await sessionFromRequest(req);
    if (!session) return res.status(401).json({ error: "Please sign in again." });
    req.user = session;
    // Identity always comes from the session, never from what the page sends.
    req.query.userId = session.userId;
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
      req.body.userId = session.userId;
      req.body.createdBy = session.userId;
    }
    next();
  } catch (err) {
    console.error("Session check failed:", err.message);
    res.status(500).json({ error: "Couldn't check your session. Try again." });
  }
});

// Slow down password guessing: per account and per visitor, 15-minute window.
const loginFailures = new Map();
function tooManyFailures(key, max) {
  const now = Date.now();
  const recent = (loginFailures.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  loginFailures.set(key, recent);
  return recent.length >= max;
}
const recordFailure = (key) => loginFailures.set(key, [...(loginFailures.get(key) || []), Date.now()]);

// Admins come from the ADMIN_USERS setting (comma-separated account names),
// never from anything a user can type, like the Team Role field.
const ADMINS = new Set(String(process.env.ADMIN_USERS || "").split(",").map(userKey).filter(Boolean));
const isAdmin = (name) => ADMINS.has(userKey(name));
// No password yet, or an admin reset it to a temporary one.
const needsNewPassword = (user) => !user?.passwordHash || !!user?.mustChangePassword;

async function revokeSessions(name) {
  const container = await sessions();
  const { resources } = await container.items
    .query({ query: "SELECT c.id FROM c WHERE c.userKey = @k", parameters: [{ name: "@k", value: userKey(name) }] })
    .fetchAll();
  await Promise.all(resources.map((r) => container.item(r.id, r.id).delete().catch(() => {})));
  sessionCache.clear(); // so revoked tokens stop working right away
  return resources.length;
}

// Body: { userId, password (optional until one is set), role }
app.post("/api/auth/login", async (req, res) => {
  try {
    const name = String(req.body?.userId || "").trim();
    const password = String(req.body?.password || "");
    const role = String(req.body?.role || "").trim().slice(0, 50);
    if (!name) return res.status(400).json({ error: "Username or display name is required." });
    if (name.length > 50) return res.status(400).json({ error: "Names can be at most 50 characters." });

    const accountKey = `acct:${userKey(name)}`;
    const ipKey = `ip:${req.ip}`;
    if (tooManyFailures(accountKey, 10) || tooManyFailures(ipKey, 30)) {
      return res.status(429).json({ error: "Too many failed sign-ins. Wait 15 minutes and try again." });
    }

    const existing = await readUser(name);
    if (existing?.passwordHash) {
      if (!(await verifyPassword(password, existing.passwordHash))) {
        recordFailure(accountKey);
        recordFailure(ipKey);
        return res.status(401).json({ error: "Wrong name or password." });
      }
    }

    // Read-modify-write so we never wipe an existing password hash.
    const now = new Date().toISOString();
    const user = {
      ...(existing || {}),
      id: userKey(name),
      userId: existing?.userId || name, // keep the original spelling, e.g. "Briana" not "briana"
      role: role || existing?.role || "Member",
      lastSeen: now,
    };
    await usersContainer.items.upsert(user);

    const token = await createSession(user);
    res.json({
      token, userId: user.userId, role: user.role, loggedInAt: now,
      needsPassword: needsNewPassword(user), passwordWasReset: !!user.mustChangePassword, isAdmin: isAdmin(user.userId),
    });
  } catch (err) {
    console.error("POST /api/auth/login error:", err.message);
    res.status(500).json({ error: "Sign-in failed. Try again." });
  }
});

app.get("/api/auth/me", async (req, res) => {
  const user = await readUser(req.user.userId);
  res.json({
    userId: req.user.userId, role: user?.role || req.user.role,
    needsPassword: needsNewPassword(user), passwordWasReset: !!user?.mustChangePassword, isAdmin: isAdmin(req.user.userId),
  });
});

// Body: { newPassword, currentPassword (required once a password exists) }
app.post("/api/auth/password", async (req, res) => {
  try {
    const newPassword = String(req.body?.newPassword || "");
    const currentPassword = String(req.body?.currentPassword || "");
    if (newPassword.length < PASSWORD_MIN) {
      return res.status(400).json({ error: `Use at least ${PASSWORD_MIN} characters.` });
    }
    if (newPassword.length > PASSWORD_MAX) {
      return res.status(400).json({ error: `Use at most ${PASSWORD_MAX} characters.` });
    }
    const user = await readUser(req.user.userId);
    if (!user) return res.status(404).json({ error: "Account not found." });
    if (user.passwordHash && !user.mustChangePassword && !(await verifyPassword(currentPassword, user.passwordHash))) {
      return res.status(401).json({ error: "Your current password is wrong." });
    }
    await usersContainer.items.upsert({
      ...user,
      passwordHash: await hashPassword(newPassword),
      passwordSetAt: new Date().toISOString(),
      mustChangePassword: false,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error("POST /api/auth/password error:", err.message);
    res.status(500).json({ error: "Couldn't save your password. Try again." });
  }
});

app.post("/api/auth/logout", async (req, res) => {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(req.get("authorization") || "");
  if (match) {
    const id = sha256(match[1]);
    sessionCache.delete(id);
    await (await sessions()).item(id, id).delete().catch(() => {});
  }
  res.status(204).end();
});

// ---------- Admin ----------
const requireAdmin = (req, res, next) =>
  isAdmin(req.user?.userId) ? next() : res.status(403).json({ error: "Admins only." });

app.get("/api/admin/users", requireAdmin, async (req, res) => {
  try {
    const { resources: users } = await usersContainer.items
      .query("SELECT c.id, c.userId, c.role, c.lastSeen, c.passwordSetAt, c.mustChangePassword, IS_DEFINED(c.passwordHash) AS hasPassword FROM c")
      .fetchAll();
    const { resources: counts } = await (await sessions()).items
      .query({
        query: "SELECT c.userKey, COUNT(1) AS n FROM c WHERE c.expiresAt > @now GROUP BY c.userKey",
        parameters: [{ name: "@now", value: new Date().toISOString() }],
      })
      .fetchAll();
    const active = new Map(counts.map((c) => [c.userKey, c.n]));
    res.json({
      users: users
        .map((u) => ({
          key: u.id,
          userId: String(u.userId || u.id).slice(0, 60), // some old test accounts have huge names
          role: String(u.role || "").slice(0, 40),
          lastSeen: u.lastSeen || null,
          hasPassword: !!u.hasPassword,
          mustChangePassword: !!u.mustChangePassword,
          isAdmin: isAdmin(u.userId),
          activeSessions: active.get(u.id) || 0,
        }))
        .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen))),
    });
  } catch (err) {
    console.error("GET /api/admin/users error:", err.message);
    res.status(500).json({ error: "Couldn't load users." });
  }
});

async function adminTarget(req, res) {
  const key = String(req.params.key || "");
  const { resource: user } = await usersContainer.item(key, key).read().catch(() => ({}));
  if (!user) { res.status(404).json({ error: "User not found." }); return null; }
  if (userKey(user.userId) === userKey(req.user.userId)) {
    res.status(400).json({ error: "Use your own account settings for yourself." });
    return null;
  }
  return user;
}

// Sets a one-time temporary password. The user signs in with it and must pick a new one.
app.post("/api/admin/users/:key/reset-password", requireAdmin, async (req, res) => {
  try {
    const user = await adminTarget(req, res);
    if (!user) return;
    const tempPassword = crypto.randomBytes(9).toString("base64url"); // 12 characters
    await usersContainer.items.upsert({ ...user, passwordHash: await hashPassword(tempPassword), mustChangePassword: true });
    await revokeSessions(user.userId);
    console.log(`Admin ${req.user.userId} reset the password for ${user.userId}`);
    res.json({ userId: user.userId, tempPassword });
  } catch (err) {
    console.error("reset-password error:", err.message);
    res.status(500).json({ error: "Couldn't reset the password." });
  }
});

app.post("/api/admin/users/:key/sign-out", requireAdmin, async (req, res) => {
  try {
    const user = await adminTarget(req, res);
    if (!user) return;
    const revoked = await revokeSessions(user.userId);
    console.log(`Admin ${req.user.userId} signed out ${user.userId} (${revoked} sessions)`);
    res.json({ userId: user.userId, revoked });
  } catch (err) {
    res.status(500).json({ error: "Couldn't sign them out." });
  }
});

// Deletes the account and its sessions. Their messages stay in the chat history.
app.delete("/api/admin/users/:key", requireAdmin, async (req, res) => {
  try {
    const user = await adminTarget(req, res);
    if (!user) return;
    await revokeSessions(user.userId);
    await usersContainer.item(user.id, user.id).delete();
    console.log(`Admin ${req.user.userId} deleted the account ${user.userId}`);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: "Couldn't delete the account." });
  }
});

app.get("/api/users", async (req, res) => {
  try {
    const { resources } = await usersContainer.items
      .query("SELECT c.userId, c.role FROM c")
      .fetchAll();
    res.json({ users: resources });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- AI summary ----------
// Summarizes one channel or DM's recent messages with Gemini. The same
// summary can be shown in the app (/api/summary) or emailed (/api/summary/email).

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Short cache so "Email me this" right after viewing a summary doesn't pay for a second Gemini call.
const summaryCache = new Map(); // key -> { at, result }
const SUMMARY_CACHE_MS = 5 * 60 * 1000;

async function buildChannelSummary({ channelId, userId, days, fresh = false }) {
  channelId = String(channelId || "").trim();
  const me = userKey(userId);
  days = Math.min(Math.max(parseInt(days, 10) || 7, 1), 30);
  if (!channelId) throw new HttpError(400, "channelId is required.");

  // Same visibility rule as /api/channels: DMs only for their members.
  const { resource: channel } = await channelsContainer.item(channelId, channelId).read().catch(() => ({}));
  if (channel?.kind === "dm" && !(channel.members || []).map(userKey).includes(me)) {
    throw new HttpError(403, "You're not in this conversation.");
  }

  const cacheKey = `${channelId}|${days}`;
  const cached = summaryCache.get(cacheKey);
  if (!fresh && cached && Date.now() - cached.at < SUMMARY_CACHE_MS) return { ...cached.result, channel };

  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const { resources: messages } = await messagesContainer.items
    .query({
      query:
        "SELECT c.userId, c.text, c.fileName, c.createdAt FROM c " +
        "WHERE (IS_DEFINED(c.channelId) ? c.channelId : 'general') = @channelId AND c.createdAt >= @since " +
        "ORDER BY c.createdAt ASC",
      parameters: [
        { name: "@channelId", value: channelId },
        { name: "@since", value: since },
      ],
    })
    .fetchAll();

  let summary = "";
  if (messages.length > 0) {
    if (!process.env.GEMINI_API_KEY) throw new HttpError(503, "AI summaries aren't set up on the server yet.");
    try {
      summary = await summarizeMessagesWithGemini(messages);
    } catch (aiErr) {
      console.error("Gemini summary error:", aiErr.message);
      throw new HttpError(502, "The AI service didn't respond. Try again in a minute.");
    }
  }
  const result = { channelId, days, messageCount: messages.length, summary };
  summaryCache.set(cacheKey, { at: Date.now(), result });
  return { ...result, channel };
}

const sendError = (res, err) => res.status(err.status || 500).json({ error: err.message });

// Body: { channelId, userId, days (optional, 1-30, default 7), fresh (optional, skip cache) }
app.post("/api/summary", async (req, res) => {
  try {
    const { channel, ...result } = await buildChannelSummary(req.body || {});
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

// Email limits. Anyone can type any address, so keep this from becoming a spam cannon.
// In-memory, so limits reset when the container restarts. Fine for a class project.
const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
const emailLog = new Map(); // key -> [timestamps]
function overLimit(key, max, windowMs) {
  const now = Date.now();
  const recent = (emailLog.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) { emailLog.set(key, recent); return true; }
  recent.push(now);
  emailLog.set(key, recent);
  return false;
}

// ---------- Weekly summary subscriptions ----------
// Subscription doc: { id, email, channelId, userId, token, createdAt, lastSentAt }
// One doc per (email, channel). The token is the secret in the unsubscribe link.
let subscriptionsContainer = null;
async function subscriptions() {
  if (!subscriptionsContainer) {
    // Serverless Cosmos account, so creating the container needs no throughput setting.
    const { container } = await db.containers.createIfNotExists({ id: "Subscriptions", partitionKey: { paths: ["/id"] } });
    subscriptionsContainer = container;
  }
  return subscriptionsContainer;
}
const subscriptionId = (email, channelId) =>
  crypto.createHash("sha256").update(`${email}|${channelId}`).digest("hex").slice(0, 32);

// Where unsubscribe links point. Set PUBLIC_API_URL if the API sits behind a different host.
const publicBase = (req) => (process.env.PUBLIC_API_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");

const channelLabelFor = (channel, channelId) =>
  channel?.kind === "dm" ? "Direct message" : "#" + String(channel?.name || channel?.id || channelId).slice(0, 50);

async function emailChannelSummary({ email, userId, channelId, days, unsubscribeUrl, weekly }) {
  const { channel, messageCount, summary, days: d } = await buildChannelSummary({ channelId, userId, days });
  if (!messageCount) return { sent: false, messageCount: 0 };
  const result = await sendWeeklySummaryEmail(
    { email, displayName: String(userId || "").trim().slice(0, 50) || "there" },
    {
      rangeLabel: `${channelLabelFor(channel, channelId)}, past ${d} day${d === 1 ? "" : "s"}`,
      messageCount,
      aiSummary: summary,
      unsubscribeUrl,
      weekly,
    }
  );
  return { sent: true, messageCount, status: result?.status };
}

// Body: { channelId, userId, days, email, weekly (optional: also send every Friday) }
app.post("/api/summary/email", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const channelId = String(req.body?.channelId || "").trim();
    const userId = String(req.body?.userId || "").trim().slice(0, 50);
    const weekly = req.body?.weekly === true;
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return res.status(400).json({ error: "Enter a valid email address." });
    }
    const HOUR = 60 * 60 * 1000;
    if (overLimit(`to:${email}`, 3, HOUR) || overLimit(`ip:${req.ip}`, 10, HOUR)) {
      return res.status(429).json({ error: "Too many summary emails. Try again in an hour." });
    }

    // Save the subscription first so the email can carry its unsubscribe link.
    let unsubscribeUrl = null;
    if (weekly) {
      const container = await subscriptions();
      const id = subscriptionId(email, channelId);
      const { resource: existing } = await container.item(id, id).read().catch(() => ({}));
      const token = existing?.token || crypto.randomBytes(16).toString("hex");
      await container.items.upsert({
        id, email, channelId, userId, token,
        createdAt: existing?.createdAt || new Date().toISOString(),
        lastSentAt: new Date().toISOString(),
      });
      unsubscribeUrl = `${publicBase(req)}/api/unsubscribe?token=${token}`;
    }

    const result = await emailChannelSummary({ email, userId, channelId, days: req.body?.days, unsubscribeUrl, weekly });
    if (!result.sent) {
      return res.status(400).json({ error: "Nothing to email. No messages in this period." });
    }
    res.json({ sent: true, weekly, status: result.status });
  } catch (err) {
    console.error("POST /api/summary/email error:", err.message);
    sendError(res, err);
  }
});

// Unsubscribe link from the email footer. Plain HTML because it opens in a browser.
app.get("/api/unsubscribe", async (req, res) => {
  const page = (msg) =>
    res.type("html").send(
      `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>TerpComms</title>` +
      `<body style="font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:grid;place-items:center;min-height:100vh;margin:0">` +
      `<p style="max-width:28rem;padding:1rem;text-align:center">${msg}</p></body>`
    );
  try {
    const token = String(req.query.token || "");
    if (!/^[a-f0-9]{32}$/.test(token)) return page("That unsubscribe link isn't valid.");
    const container = await subscriptions();
    const { resources } = await container.items
      .query({ query: "SELECT c.id FROM c WHERE c.token = @t", parameters: [{ name: "@t", value: token }] })
      .fetchAll();
    await Promise.all(resources.map((r) => container.item(r.id, r.id).delete().catch(() => {})));
    page(resources.length ? "You're unsubscribed. No more weekly summaries for this conversation." : "You're already unsubscribed.");
  } catch (err) {
    console.error("GET /api/unsubscribe error:", err.message);
    page("Something went wrong. Try the link again in a minute.");
  }
});

// Called by the scheduled GitHub Actions workflow every Friday evening.
// Protected by a shared secret in the x-cron-secret header (CRON_SECRET on the server).
function cronAuthorized(req) {
  const expected = process.env.CRON_SECRET || "";
  const given = String(req.get("x-cron-secret") || "");
  if (!expected) return false;
  const hash = (v) => crypto.createHash("sha256").update(v).digest();
  return crypto.timingSafeEqual(hash(expected), hash(given));
}

app.post("/api/summary/weekly-run", async (req, res) => {
  if (!process.env.CRON_SECRET) return res.status(503).json({ error: "CRON_SECRET isn't set on the server." });
  if (!cronAuthorized(req)) return res.status(401).json({ error: "Unauthorized." });

  const report = { sent: 0, skippedQuiet: 0, skippedRecent: 0, failed: 0 };
  try {
    const container = await subscriptions();
    const { resources: subs } = await container.items.query("SELECT * FROM c").fetchAll();
    // If the workflow is retried, don't email anyone twice in the same week.
    const sixDaysAgo = Date.now() - 6 * 24 * 60 * 60 * 1000;

    // One at a time, so a big list doesn't trip the Gemini rate limit.
    for (const sub of subs) {
      if (sub.lastSentAt && Date.parse(sub.lastSentAt) > sixDaysAgo && req.query.force !== "1") {
        report.skippedRecent++;
        continue;
      }
      try {
        const result = await emailChannelSummary({
          email: sub.email,
          userId: sub.userId,
          channelId: sub.channelId,
          days: 7,
          unsubscribeUrl: `${publicBase(req)}/api/unsubscribe?token=${sub.token}`,
          weekly: true,
        });
        if (!result.sent) { report.skippedQuiet++; continue; }
        await container.items.upsert({ ...sub, lastSentAt: new Date().toISOString() });
        report.sent++;
      } catch (err) {
        report.failed++;
        console.error(`Weekly summary failed for subscription ${sub.id}:`, err.message);
      }
    }
    console.log("Weekly summary run:", report);
    res.json({ subscriptions: subs.length, ...report });
  } catch (err) {
    console.error("POST /api/summary/weekly-run error:", err.message);
    res.status(500).json({ error: err.message, ...report });
  }
});

// ---------- Workspaces ----------
// Workspace doc: { id, name, members (null = everyone), createdBy, createdAt }
// Each workspace has its own channels. DMs live outside workspaces.
const canSee = (ws, me) => !ws.members || ws.members.map(userKey).includes(me);

app.get("/api/workspaces", async (req, res) => {
  try {
    const me = userKey(req.query.userId);
    let { resources } = await workspacesContainer.items.query("SELECT * FROM c").fetchAll();
    if (!resources.some((w) => w.id === DEFAULT_WORKSPACE.id)) {
      const { resource } = await workspacesContainer.items.upsert({
        ...DEFAULT_WORKSPACE, createdBy: "system", createdAt: new Date().toISOString(),
      });
      resources = [resource, ...resources];
    }
    res.json({ workspaces: resources.filter((w) => canSee(w, me)) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/workspaces", async (req, res) => {
  try {
    const name = (req.body.name || "").trim();
    const createdBy = (req.body.createdBy || "Anonymous").trim();
    if (!name) return res.status(400).json({ error: "Workspace name is required." });
    const now = new Date().toISOString();
    const workspace = {
      id: `${slugify(name) || "workspace"}-${crypto.randomBytes(3).toString("hex")}`,
      name,
      members: req.body.members === null ? null : cleanMembers([createdBy, ...(req.body.members || [])]),
      createdBy,
      createdAt: now,
    };
    const { resource } = await workspacesContainer.items.create(workspace);
    // Every new workspace starts with a #general channel.
    await channelsContainer.items.create({
      id: `general-${crypto.randomBytes(3).toString("hex")}`,
      kind: "channel",
      workspaceId: resource.id,
      name: "general",
      topic: `General chat for ${name}`,
      createdBy,
      createdAt: now,
    });
    res.status(201).json(resource);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/workspaces/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { resource: existing } = await workspacesContainer.item(id, id).read();
    if (!existing) return res.status(404).json({ error: "Workspace not found." });
    const updated = { ...existing };
    if (typeof req.body.name === "string") {
      updated.name = req.body.name.trim();
      if (!updated.name) return res.status(400).json({ error: "Workspace name is required." });
    }
    if (req.body.members === null) updated.members = null;
    else if (Array.isArray(req.body.members)) updated.members = cleanMembers(req.body.members);
    const { resource } = await workspacesContainer.item(id, id).replace(updated);
    res.json(resource);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/workspaces/:id", async (req, res) => {
  try {
    const id = req.params.id;
    if (id === DEFAULT_WORKSPACE.id) return res.status(400).json({ error: "The Group 9 workspace can't be deleted." });
    await workspacesContainer.item(id, id).delete();
    const { resources } = await channelsContainer.items
      .query({ query: "SELECT c.id FROM c WHERE c.workspaceId = @id", parameters: [{ name: "@id", value: id }] })
      .fetchAll();
    await Promise.all(resources.map((c) => deleteChannelAndMessages(c.id)));
    res.status(204).end();
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: "Workspace not found." });
    res.status(500).json({ error: err.message });
  }
});

// ---------- Channels and DMs ----------
// Channel doc: { id, kind: "channel" | "dm", workspaceId (channels), name, topic, members (dm only), createdBy, createdAt }
app.get("/api/channels", async (req, res) => {
  try {
    const me = userKey(req.query.userId);
    let { resources } = await channelsContainer.items.query("SELECT * FROM c").fetchAll();

    // First run: seed the starter channels so Group 9 isn't empty.
    if (!resources.some((c) => c.kind !== "dm" && workspaceOf(c) === DEFAULT_WORKSPACE.id)) {
      const now = new Date().toISOString();
      const seeded = await Promise.all(
        DEFAULT_CHANNELS.map((c) =>
          channelsContainer.items
            .upsert({ ...c, kind: "channel", workspaceId: DEFAULT_WORKSPACE.id, createdBy: "system", createdAt: now })
            .then((r) => r.resource)
        )
      );
      resources = resources.concat(seeded);
    }

    // Only list channels from workspaces you can see, and DMs you're in.
    const { resources: workspaces } = await workspacesContainer.items.query("SELECT * FROM c").fetchAll();
    const hidden = new Set(workspaces.filter((w) => !canSee(w, me)).map((w) => w.id));
    const visible = resources.filter((c) =>
      c.kind === "dm"
        ? me && (c.members || []).map(userKey).includes(me)
        : !hidden.has(workspaceOf(c))
    );
    res.json({ channels: visible });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/channels", async (req, res) => {
  try {
    const kind = req.body.kind === "dm" ? "dm" : "channel";
    const createdBy = (req.body.createdBy || "Anonymous").trim();
    const now = new Date().toISOString();

    if (kind === "dm") {
      const members = cleanMembers([createdBy, ...(req.body.members || [])]);
      // Same people = same DM, so opening a DM twice doesn't make duplicates.
      const id = "dm-" + members.map(userKey).sort().join("--").replace(/[^a-z0-9-]/g, "_");
      const existing = await channelsContainer.item(id, id).read().then((r) => r.resource).catch(() => null);
      if (existing) return res.status(200).json(existing);
      const name = (req.body.name || "").trim();
      const { resource } = await channelsContainer.items.create({ id, kind, name, members, createdBy, createdAt: now });
      return res.status(201).json(resource);
    }

    const name = slugify(req.body.name);
    if (!name) return res.status(400).json({ error: "Channel name is required." });
    const item = {
      id: `${name}-${crypto.randomBytes(3).toString("hex")}`,
      kind,
      workspaceId: (req.body.workspaceId || DEFAULT_WORKSPACE.id).trim(),
      name,
      topic: (req.body.topic || "").trim(),
      createdBy,
      createdAt: now,
    };
    const { resource } = await channelsContainer.items.create(item);
    res.status(201).json(resource);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/channels/:id", async (req, res) => {
  try {
    const { resource: existing } = await channelsContainer.item(req.params.id, req.params.id).read();
    if (!existing) return res.status(404).json({ error: "Channel not found." });

    const updated = { ...existing };
    if (typeof req.body.name === "string") {
      updated.name = existing.kind === "dm" ? req.body.name.trim() : slugify(req.body.name);
      if (existing.kind !== "dm" && !updated.name) {
        return res.status(400).json({ error: "Channel name is required." });
      }
    }
    if (typeof req.body.topic === "string") updated.topic = req.body.topic.trim();

    const { resource } = await channelsContainer.item(existing.id, existing.id).replace(updated);
    res.json(resource);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/channels/:id", async (req, res) => {
  try {
    const id = req.params.id;
    if (id === "general") return res.status(400).json({ error: "#general can't be deleted." });
    const { resource: existing } = await channelsContainer.item(id, id).read();
    if (!existing) return res.status(404).json({ error: "Channel not found." });
    await deleteChannelAndMessages(id);
    res.status(204).end();
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: "Channel not found." });
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/messages", async (req, res) => {
  try {
    const channelId = (req.query.channelId || "general").trim() || "general";
    // DMs are only readable by their members.
    const { resource: channel } = await channelsContainer.item(channelId, channelId).read().catch(() => ({}));
    if (channel?.kind === "dm" && !(channel.members || []).map(userKey).includes(userKey(req.user.userId))) {
      return res.status(403).json({ error: "You're not in this conversation." });
    }
    const querySpec = {
      query:
        "SELECT * FROM c WHERE (IS_DEFINED(c.channelId) ? c.channelId : 'general') = @channelId ORDER BY c.createdAt DESC",
      parameters: [{ name: "@channelId", value: channelId }],
    };
    const { resources } = await messagesContainer.items.query(querySpec).fetchAll();
   const messages = resources.map((doc) => ({
      ...doc,
      fileUrl: doc.blobName ? getReadSasUrl(doc.blobName) : null,
      downloadUrl: doc.blobName
        ? getReadSasUrl(doc.blobName, doc.fileName || doc.blobName)
        : null,
    }));
    res.json({ channelId, messages });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/messages", upload.single("file"), async (req, res) => {
  try {
    // multer replaces req.body, so take the sender from the session, not the form.
    const userId = req.user.userId;
    const text = (req.body.text || "").trim();
    const channelId = (req.body.channelId || "general").trim() || "general";
    const { resource: channel } = await channelsContainer.item(channelId, channelId).read().catch(() => ({}));
    if (channel?.kind === "dm" && !(channel.members || []).map(userKey).includes(userKey(userId))) {
      return res.status(403).json({ error: "You're not in this conversation." });
    }

    if (!text && !req.file) {
      return res.status(400).json({ error: "Please include a message or a file." });
    }

    let blobName = null;
    let fileName = null;

    if (req.file && req.file.buffer.length > 0) {
      await blobContainerClient.createIfNotExists();
      const safeName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
      blobName = `${Date.now()}-${safeName}`;
      fileName = req.file.originalname;

      const blockBlobClient = blobContainerClient.getBlockBlobClient(blobName);
      await blockBlobClient.uploadData(req.file.buffer, {
        blobHTTPHeaders: { blobContentType: req.file.mimetype || "application/octet-stream" },
      });
    }

    const item = {
      id: crypto.randomUUID(),
      channelId,
      userId,
      text,
      blobName,
      fileName,
      fileType: req.file ? req.file.mimetype || null : null,
      fileSize: req.file ? req.file.size : null,
      // Set when this message announces a meeting, so the chat can show a meeting card
      eventId: (req.body.eventId || "").trim() || null,
      createdAt: new Date().toISOString(),
    };

    const { resource: created } = await messagesContainer.items.create(item);
    res.status(201).json({
      ...created,
      fileUrl: created.blobName ? getReadSasUrl(created.blobName) : null,
      downloadUrl: created.blobName
        ? getReadSasUrl(created.blobName, created.fileName || created.blobName)
        : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Authors can delete their own messages; admins can delete any message.
app.delete("/api/messages/:id", async (req, res) => {
  try {
    const id = String(req.params.id);
    const { resource: msg } = await messagesContainer.item(id, id).read().catch(() => ({}));
    if (!msg) return res.status(404).json({ error: "Message not found." });
    const mine = userKey(msg.userId) === userKey(req.user.userId);
    if (!mine && !isAdmin(req.user.userId)) {
      return res.status(403).json({ error: "You can only delete your own messages." });
    }
    await messagesContainer.item(id, id).delete();
    if (msg.blobName) await blobContainerClient.deleteBlob(msg.blobName).catch(() => {});
    if (!mine) console.log(`Admin ${req.user.userId} deleted a message by ${String(msg.userId).slice(0, 50)}`);
    res.status(204).end();
  } catch (err) {
    console.error("DELETE /api/messages error:", err.message);
    res.status(500).json({ error: "Couldn't delete the message." });
  }
});

app.get("/api/events", async (req, res) => {
  try {
    const { resources } = await eventsContainer.items
      .query("SELECT * FROM c")
      .fetchAll();

    resources.sort((a, b) => {
      const dateCmp = String(a.date || "").localeCompare(String(b.date || ""));
      if (dateCmp !== 0) return dateCmp;
      return String(a.time || a.startTime || "").localeCompare(
        String(b.time || b.startTime || "")
      );
    });

    res.json({ events: resources });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/events", async (req, res) => {
  try {
    const str = (v) => (typeof v === "string" ? v.trim() : "");
    const title = str(req.body.title);
    const date = str(req.body.date);
    // startTime replaces the old "time" field; older clients still send "time"
    const startTime = str(req.body.startTime) || str(req.body.time);
    const createdBy = str(req.body.createdBy) || "Anonymous";

    if (!title || !date) {
      return res.status(400).json({ error: "Event title and date are required." });
    }

    const eventItem = {
      id: crypto.randomUUID(),
      title,
      date,
      startTime,
      endTime: str(req.body.endTime),
      time: startTime,
      description: str(req.body.description),
      channelId: str(req.body.channelId) || null,
      workspaceId: str(req.body.workspaceId) || null,
      createdBy,
      createdAt: new Date().toISOString(),
    };

    const { resource: created } = await eventsContainer.items.create(eventItem);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/events/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { resource: existing } = await eventsContainer.item(id, id).read();
    if (!existing) return res.status(404).json({ error: "Event not found." });

    const updated = { ...existing, updatedAt: new Date().toISOString() };
    for (const field of ["title", "date", "startTime", "endTime", "description"]) {
      if (typeof req.body[field] === "string") updated[field] = req.body[field].trim();
    }
    for (const field of ["channelId", "workspaceId"]) {
      if (typeof req.body[field] === "string") updated[field] = req.body[field].trim() || null;
    }
    updated.time = updated.startTime || "";
    if (!updated.title || !updated.date) {
      return res.status(400).json({ error: "Event title and date are required." });
    }

    const { resource } = await eventsContainer.item(id, id).replace(updated);
    res.json(resource);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/events/:id", async (req, res) => {
  try {
    await eventsContainer.item(req.params.id, req.params.id).delete();
    res.status(204).end();
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: "Event not found." });
    res.status(500).json({ error: err.message });
  }
});


app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});