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

async function sendWeeklySummaryEmail(user, summary) {
  const senderAddress = process.env.ACS_SENDER_ADDRESS;
  if (!senderAddress) {
    throw new Error("Missing ACS_SENDER_ADDRESS environment variable.");
  }

  const recipientName = user.displayName || user.userId || "there";
  const rangeLabel = summary.rangeLabel || "Past 7 Days";
  const aiSummary = (summary.aiSummary || "").trim();

  const plainTextAiSection = aiSummary
    ? `\nAI Message Summary:\n${aiSummary}\n`
    : "";

  const htmlAiSection = aiSummary
    ? `
      <h3>AI Message Summary</h3>
      <div style="white-space: pre-line;">${escapeHtml(aiSummary)}</div>
    `
    : "";

  const message = {
    senderAddress,
    recipients: {
      to: [{ address: user.email, displayName: recipientName }],
    },
    content: {
      subject: `Group 9 CommApp Weekly Summary (${rangeLabel})`,
      plainText:
        `Hi ${recipientName},\n\n` +
        `Here is your weekly summary for ${rangeLabel}:\n` +
        `- New messages: ${summary.messageCount ?? 0}\n` +
        `- Upcoming events: ${summary.eventCount ?? 0}\n` +
        `- Active channels: ${summary.channelCount ?? 0}\n` +
        plainTextAiSection,
      html: `
        <p>Hi ${escapeHtml(recipientName)},</p>
        <p>Here is your weekly summary for <strong>${escapeHtml(rangeLabel)}</strong>:</p>
        <ul>
          <li><strong>New messages:</strong> ${summary.messageCount ?? 0}</li>
          <li><strong>Upcoming events:</strong> ${summary.eventCount ?? 0}</li>
          <li><strong>Active channels:</strong> ${summary.channelCount ?? 0}</li>
        </ul>
        ${htmlAiSection}
      `,
    },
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