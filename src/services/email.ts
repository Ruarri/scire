import { Env } from "../types.js";

export class EmailService {
  private apiKey: string | undefined;
  private toEmail: string | undefined;

  constructor(env: Env) {
    this.apiKey = env.RESEND_API_KEY;
    this.toEmail = env.NOTIFICATION_EMAIL;
  }

  async sendProcessingComplete(
    caseName: string,
    documentNames: string[],
    eventCount: number,
    flaggedPages: number
  ): Promise<void> {
    if (!this.apiKey || !this.toEmail) {
      console.log(
        "[email] Not configured, skipping notification"
      );
      return;
    }

    const docList = documentNames
      .map((n) => `  - ${n}`)
      .join("\n");

    const html = `
      <h2>Scire: Documents Processed</h2>
      <p><strong>Case:</strong> ${escapeHtml(caseName)}</p>
      <p><strong>Documents processed:</strong></p>
      <ul>
        ${documentNames.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}
      </ul>
      <p><strong>Timeline events extracted:</strong> ${eventCount}</p>
      ${flaggedPages > 0 ? `<p style="color: #c00;"><strong>Pages missing Bates numbers:</strong> ${flaggedPages} — review required</p>` : ""}
    `;

    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        from: "Scire <notifications@scire.app>",
        to: [this.toEmail],
        subject: `Scire: ${documentNames.length} document(s) processed for ${caseName}`,
        html,
        text: `Scire: Documents Processed\n\nCase: ${caseName}\n\nDocuments:\n${docList}\n\nTimeline events: ${eventCount}\nFlagged pages: ${flaggedPages}`,
      }),
    });
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
