// Outgoing mail per InFlow vendor (user ask 2026-12-29). Each vendor keeps
// its own mail account — display name, email address, server, port, SSL
// mode, username and password (InFlow → Vendor → Email settings) — and the
// invoices of its orders are emailed to the customer from it.
//
// The password is kept encrypted (AES-256-GCM, key from INFLOW_MAIL_KEY) and
// never leaves the server: every view carries `hasPassword` only. Without
// the key a password cannot be saved or read, and nothing is sent.
//
//   SSL mode "explicit" = STARTTLS (port 587): the connection starts plain
//     and MUST upgrade before the sign-in — never a password in the clear.
//   SSL mode "implicit" = TLS from the first byte (port 465).

const crypto = require("crypto");
const nodemailer = require("nodemailer");

const SSL_MODES = {
  explicit: { label: "Explicit (STARTTLS)", port: 587 },
  implicit: { label: "Implicit (SSL/TLS)", port: 465 },
};
// the ports mail is submitted on — nothing else is dialled
const PORTS = [587, 465, 25, 2525];
const EMAIL_RE = /^[^\s@<>,;"()]+@[^\s@<>,;"()]+\.[^\s@<>,;"()]+$/;
// a public host name: no IP address, no bare "localhost"
const HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const PRIVATE_HOST_RE = /\.(internal|local|localhost|lan|home|corp|intranet)$/i;

function coded(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// ── the password at rest ────────────────────────────────────────────
function mailKey() {
  const raw = String(process.env.INFLOW_MAIL_KEY || "");
  if (raw.length < 32) return null;
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}
function canKeepPasswords() {
  return !!mailKey();
}
const NO_KEY_MESSAGE =
  "Email passwords can't be kept on this server yet — INFLOW_MAIL_KEY is not set in its environment.";

function encryptSecret(plain) {
  const key = mailKey();
  if (!key) throw coded("NO_KEY", NO_KEY_MESSAGE);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}
function decryptSecret(enc) {
  const key = mailKey();
  if (!key) throw coded("NO_KEY", NO_KEY_MESSAGE);
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(String(enc.iv), "base64"));
    d.setAuthTag(Buffer.from(String(enc.tag), "base64"));
    return Buffer.concat([d.update(Buffer.from(String(enc.data), "base64")), d.final()]).toString("utf8");
  } catch (e) {
    throw coded(
      "BAD_SECRET",
      "The saved email password can't be read on this server — enter it again on InFlow → Company → Email settings.",
    );
  }
}
function hasPassword(s) {
  return !!(s && s.password && s.password.data && s.password.iv && s.password.tag);
}

// ── what the pages see (never the password) ─────────────────────────
function view(s) {
  const d = s || {};
  const out = {
    displayName: d.displayName || "",
    email: d.email || "",
    host: d.host || "",
    port: d.port || null,
    sslMode: SSL_MODES[d.sslMode] ? d.sslMode : "",
    username: d.username || "",
    hasPassword: hasPassword(d),
    updatedAt: d.updatedAt || null,
    updatedBy: d.updatedBy || "",
    // the last sign-in check / test email
    testedAt: d.testedAt || null,
    testOk: d.testOk === true ? true : d.testOk === false ? false : null,
    testError: d.testError || "",
  };
  out.ready = !!(out.email && out.host && out.port && out.sslMode && out.username && out.hasPassword);
  return out;
}

// "a@x.com, b@y.com; c@z.com" → { list } or { error }
function addressList(v, max) {
  const cap = max || 10;
  const parts = String(v == null ? "" : v)
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const list = [];
  const seen = new Set();
  for (const a of parts) {
    if (a.length > 200 || !EMAIL_RE.test(a)) return { error: '"' + a.slice(0, 80) + "\" doesn't look like an email address" };
    const k = a.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    list.push(a);
  }
  if (list.length > cap) return { error: "Too many addresses (" + cap + " at most)" };
  return { list };
}

// Body → { settings } to store, or { error }. `current` is what is saved now.
// A blank password keeps the saved one — unless the server or the username
// changed: a saved password is only ever sent to the account it was typed for.
function settingsFrom(body, current) {
  const b = body || {};
  const cur = current || {};
  const text = (k) => String(b[k] == null ? "" : b[k]).trim();

  const displayName = text("displayName").replace(/[\r\n"<>]+/g, " ").replace(/\s+/g, " ").trim();
  if (displayName.length > 120) return { error: "Display Name is too long (120 characters at most)" };

  const email = text("email");
  if (!email) return { error: "Enter the Email Address invoices are sent from" };
  if (email.length > 200 || !EMAIL_RE.test(email)) return { error: "That Email Address doesn't look right" };

  const host = text("host").toLowerCase();
  if (!host) return { error: "Enter the Server (for example smtp.zoho.com)" };
  if (!HOST_RE.test(host) || PRIVATE_HOST_RE.test(host)) {
    return { error: "The Server must be a mail server's name, like smtp.zoho.com" };
  }

  let sslMode = text("sslMode").toLowerCase();
  let port = text("port") === "" ? null : Number(b.port);
  if (!sslMode) sslMode = port === 465 ? "implicit" : "explicit";
  if (!SSL_MODES[sslMode]) return { error: "SSL Mode must be Explicit or Implicit" };
  if (port == null) port = SSL_MODES[sslMode].port;
  if (!PORTS.includes(port)) return { error: "The Port must be one of " + PORTS.join(", ") };
  if (port === 465 && sslMode !== "implicit") {
    return { error: "Port 465 goes with SSL Mode Implicit — Explicit (STARTTLS) uses port 587" };
  }
  if (port === 587 && sslMode !== "explicit") {
    return { error: "Port 587 goes with SSL Mode Explicit — Implicit (SSL/TLS) uses port 465" };
  }

  const username = text("username") || email;
  if (username.length > 200) return { error: "Username is too long (200 characters at most)" };

  let password = hasPassword(cur) ? cur.password : null;
  const typed = typeof b.password === "string" ? b.password : "";
  let secretChanged = false;
  if (typed) {
    if (typed.length > 500) return { error: "Password is too long (500 characters at most)" };
    if (!canKeepPasswords()) return { error: NO_KEY_MESSAGE };
    password = encryptSecret(typed);
    secretChanged = true;
  } else if (!password) {
    return { error: "Enter the Password" };
  } else if (cur.host !== host || cur.username !== username) {
    return { error: "Enter the Password again — the Server or the Username changed" };
  }

  const settings = { displayName, email, host, port, sslMode, username, password };
  // the last check stands only while what it checked is unchanged
  const same =
    !secretChanged &&
    cur.email === email && cur.host === host && cur.port === port &&
    cur.sslMode === sslMode && cur.username === username;
  if (same && cur.testedAt) {
    settings.testedAt = cur.testedAt;
    if (cur.testOk === true || cur.testOk === false) settings.testOk = cur.testOk;
    if (cur.testError) settings.testError = cur.testError;
    if (cur.testedBy) settings.testedBy = cur.testedBy;
  }
  return { settings };
}

// ── sending ─────────────────────────────────────────────────────────
function transportOptions(s, password) {
  const implicit = s.sslMode === "implicit";
  return {
    host: s.host,
    port: s.port,
    secure: implicit, // TLS from the first byte
    requireTLS: !implicit, // STARTTLS, or no sign-in at all
    auth: { user: s.username, pass: password },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 45000,
  };
}

function openTransport(s) {
  if (!view(s).ready) throw coded("NOT_READY", "The email settings are not complete");
  return nodemailer.createTransport(transportOptions(s, decryptSecret(s.password)));
}

// Signs in to the mail server without sending anything.
async function verify(s) {
  const t = openTransport(s);
  try {
    await t.verify();
  } finally {
    if (typeof t.close === "function") t.close();
  }
}

// mail: { to, cc, subject, text, attachments }. From is the vendor's account.
async function send(s, mail, fallbackName) {
  const t = openTransport(s);
  try {
    return await t.sendMail({
      ...mail,
      from: { name: s.displayName || String(fallbackName || ""), address: s.email },
    });
  } finally {
    if (typeof t.close === "function") t.close();
  }
}

// A failure in words for the page. Never the password: the library's errors
// carry the server's answer, not what was sent.
function errorMessage(e, s) {
  const where = s && s.host ? s.host + ":" + s.port : "the mail server";
  const code = e && e.code;
  const said = String((e && e.response) || "").replace(/\s+/g, " ").trim().slice(0, 240);
  const detail = said ? " (" + said + ")" : "";
  if (code === "NO_KEY" || code === "BAD_SECRET" || code === "NOT_READY") return e.message;
  if (code === "EAUTH") return where + " refused the Username or Password" + detail;
  if (code === "EDNS" || code === "ENOTFOUND") return 'Can\'t find the mail server "' + ((s && s.host) || "") + '" — check the Server';
  if (code === "ETIMEDOUT" || code === "ECONNECTION" || code === "ESOCKET" || code === "ECONNREFUSED" || code === "ECONNRESET") {
    return "Could not connect to " + where + " — check the Server, Port and SSL Mode" + detail;
  }
  if (code === "ETLS" || code === "EPROTOCOL") return where + " did not offer a secure connection — check the Port and SSL Mode" + detail;
  if (code === "EENVELOPE") return where + " refused an address" + detail;
  if (code === "EMESSAGE") return where + " refused the message" + detail;
  return said || String((e && e.message) || "The email could not be sent").slice(0, 300);
}

module.exports = {
  SSL_MODES,
  PORTS,
  EMAIL_RE,
  canKeepPasswords,
  encryptSecret,
  decryptSecret,
  view,
  addressList,
  settingsFrom,
  transportOptions,
  verify,
  send,
  errorMessage,
};
