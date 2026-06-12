import { Env, DriveFile } from "../types.js";
import { D1Like } from "../db.js";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

export class GoogleDriveService {
  private env: Env;
  private db: D1Like;

  constructor(env: Env) {
    this.env = env;
    this.db = env.DB;
  }

  async getAccessToken(): Promise<string> {
    const row = await this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind("google_refresh_token")
      .first<{ value: string }>();

    if (!row) {
      throw new Error(
        "Google Drive not connected. Visit /settings to authorize."
      );
    }

    const resp = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: this.env.GOOGLE_CLIENT_ID,
        client_secret: this.env.GOOGLE_CLIENT_SECRET,
        refresh_token: row.value,
        grant_type: "refresh_token",
      }),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Google OAuth refresh failed: ${text}`);
    }

    const data = (await resp.json()) as {
      access_token: string;
    };
    return data.access_token;
  }

  // Walk the folder tree and return every non-folder file
  // (PDFs, Google Docs, images, etc.) reachable from the
  // root. Subfolders are traversed breadth-first. File IDs
  // are deduped in case the same file is shortcut'd into
  // multiple folders. Safety cap prevents runaway recursion
  // on pathological or cycled folder graphs.
  async listFiles(folderId: string): Promise<DriveFile[]> {
    const FOLDER_MIME =
      "application/vnd.google-apps.folder";
    const MAX_FOLDERS = 500;

    const token = await this.getAccessToken();
    const collected = new Map<string, DriveFile>();
    const queue: string[] = [folderId];
    const visited = new Set<string>([folderId]);

    while (queue.length > 0) {
      if (visited.size > MAX_FOLDERS) {
        throw new Error(
          `Drive listFiles aborted: traversed ${visited.size} folders (cap ${MAX_FOLDERS})`
        );
      }

      const currentFolder = queue.shift()!;
      let pageToken: string | undefined;

      do {
        const params = new URLSearchParams({
          q: `'${currentFolder}' in parents and trashed = false`,
          fields:
            "nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum)",
          pageSize: "100",
          orderBy: "modifiedTime desc",
        });
        if (pageToken) params.set("pageToken", pageToken);

        const resp = await fetch(
          `${DRIVE_API}/files?${params}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );

        if (!resp.ok) {
          const text = await resp.text();
          throw new Error(`Drive API list failed: ${text}`);
        }

        const data = (await resp.json()) as {
          files: DriveFile[];
          nextPageToken?: string;
        };

        for (const f of data.files) {
          if (f.mimeType === FOLDER_MIME) {
            if (!visited.has(f.id)) {
              visited.add(f.id);
              queue.push(f.id);
            }
          } else if (!collected.has(f.id)) {
            collected.set(f.id, f);
          }
        }
        pageToken = data.nextPageToken;
      } while (pageToken);
    }

    return Array.from(collected.values());
  }

  async downloadFile(fileId: string): Promise<ArrayBuffer> {
    const token = await this.getAccessToken();
    const resp = await fetch(
      `${DRIVE_API}/files/${fileId}?alt=media`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Drive download failed: ${text}`);
    }

    return resp.arrayBuffer();
  }

  async exportAsPdf(fileId: string): Promise<ArrayBuffer> {
    const token = await this.getAccessToken();
    const resp = await fetch(
      `${DRIVE_API}/files/${fileId}/export?mimeType=application/pdf`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Drive export failed: ${text}`);
    }

    return resp.arrayBuffer();
  }

  async getFileMetadata(
    fileId: string
  ): Promise<DriveFile> {
    const token = await this.getAccessToken();
    const params = new URLSearchParams({
      fields: "id,name,mimeType,size,modifiedTime,md5Checksum",
    });
    const resp = await fetch(
      `${DRIVE_API}/files/${fileId}?${params}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Drive metadata failed: ${text}`);
    }

    return (await resp.json()) as DriveFile;
  }

  static getAuthUrl(
    clientId: string,
    redirectUri: string
  ): string {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope:
        "https://www.googleapis.com/auth/drive.readonly",
      access_type: "offline",
      prompt: "consent",
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  }

  static async exchangeCode(
    code: string,
    clientId: string,
    clientSecret: string,
    redirectUri: string
  ): Promise<{
    access_token: string;
    refresh_token: string;
  }> {
    const resp = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Google OAuth exchange failed: ${text}`
      );
    }

    return (await resp.json()) as {
      access_token: string;
      refresh_token: string;
    };
  }
}
