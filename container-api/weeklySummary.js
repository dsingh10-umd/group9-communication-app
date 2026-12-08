const { EmailClient } = require("@azure/communication-email");

function getEmailClient() {
  const connectionString = process.env.ACS_EMAIL_CONNECTION_STRING;
  if (!connectionString) {
    throw new Error("Missing ACS_EMAIL_CONNECTION_STRING environment variable.");
  }
  return new EmailClient(connectionString);
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Gemini answers in Markdown ("* **Label:** text"). Email clients don't render
// Markdown, so turn bullets into <li> and **bold** into <strong>.
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;

function summaryToHtml(markdown) {
  const inline = (line) =>
    escapeHtml(line).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const lines = String(markdown).split("\n").map((l) => l.trim()).filter(Boolean);
  let html = "";
  let inList = false;
  for (const line of lines) {
    if (BULLET.test(line)) {
      if (!inList) { html += "<ul>"; inList = true; }
      html += `<li>${inline(line.replace(BULLET, ""))}</li>`;
    } else {
      if (inList) { html += "</ul>"; inList = false; }
      html += `<p>${inline(line.replace(/^#+\s*/, ""))}</p>`;
    }
  }
  return inList ? html + "</ul>" : html;
}

function summaryToPlainText(markdown) {
  return String(markdown)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (BULLET.test(l) ? "- " + l.replace(BULLET, "") : l.replace(/^#+\s*/, "")))
    .join("\n")
    .replace(/\*\*(.+?)\*\*/g, "$1");
}

async function sendWeeklySummaryEmail(user, summary) {
  const senderAddress = process.env.ACS_SENDER_ADDRESS;
  if (!senderAddress) {
    throw new Error("Missing ACS_SENDER_ADDRESS environment variable.");
  }

  const recipientName = user.displayName || user.userId || "there";
  const rangeLabel = summary.rangeLabel || "Past 7 Days";
  const aiSummary = (summary.aiSummary || "").trim();

  const plainTextAiSection = aiSummary
    ? `\nAI Message Summary:\n${summaryToPlainText(aiSummary)}\n`
    : "";

  const htmlAiSection = aiSummary
    ? `
      <h3>AI Message Summary</h3>
      ${summaryToHtml(aiSummary)}
    `
    : "";

  // Only show the counts we were actually given, so the email never shows made-up numbers.
  const stats = [
    ["New messages", summary.messageCount],
    ["Upcoming events", summary.eventCount],
    ["Active channels", summary.channelCount],
  ].filter(([, n]) => typeof n === "number");

  // Footer: say why they got this, and give weekly subscribers a way out.
  const unsubscribeUrl = summary.unsubscribeUrl || "";
  const why = summary.weekly
    ? "You're getting this every Friday because you turned on weekly summaries in TerpComms."
    : "You asked TerpComms to email you this summary.";
  const plainFooter = `\n--\n${why}` + (unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}\n` : "\n");
  const htmlFooter = `
    <hr style="border:none;border-top:1px solid #ddd;margin:24px 0 12px">
    <p style="color:#666;font-size:12px">${escapeHtml(why)}${
      unsubscribeUrl ? ` <a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a>.` : ""
    }</p>`;

  const message = {
    senderAddress,
    recipients: {
      to: [{ address: user.email, displayName: recipientName }],
    },
    content: {
      subject: `TerpComms ${summary.weekly ? "weekly " : ""}summary (${rangeLabel})`,
      plainText:
        `Hi ${recipientName},\n\n` +
        `Here is your summary for ${rangeLabel}:\n` +
        stats.map(([k, n]) => `- ${k}: ${n}\n`).join("") +
        plainTextAiSection +
        plainFooter,
      html: `
        <p>Hi ${escapeHtml(recipientName)},</p>
        <p>Here is your summary for <strong>${escapeHtml(rangeLabel)}</strong>:</p>
        ${stats.length ? `<ul>${stats.map(([k, n]) => `<li><strong>${k}:</strong> ${n}</li>`).join("")}</ul>` : ""}
        ${htmlAiSection}
        ${htmlFooter}
      `,
    },
    // Lets Gmail and Outlook show their own Unsubscribe button.
    ...(unsubscribeUrl ? { headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` } } : {}),
  };

  try {
    const client = getEmailClient();
    const poller = await client.beginSend(message);
    return await poller.pollUntilDone();
  } catch (err) {
    console.error("Weekly summary email send failed:", err);
    throw new Error("Unable to send weekly summary email.");
  }
}

module.exports = { sendWeeklySummaryEmail };