// @ts-nocheck
import { config } from "../../package.json";

const DEFAULT_PORT = 23125;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

type AttachRequest = {
  parentKey: string;
  filePath: string;
  title?: string;
  libraryID?: number;
};

type HttpRequest = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
};

function jsonResponse(status: number, body: object) {
  const text = JSON.stringify(body, null, 2);
  return [
    `HTTP/1.1 ${status} ${statusText(status)}`,
    "Content-Type: application/json; charset=utf-8",
    `Content-Length: ${new TextEncoder().encode(text).length}`,
    "Access-Control-Allow-Origin: http://127.0.0.1",
    "Access-Control-Allow-Methods: GET, POST, OPTIONS",
    "Access-Control-Allow-Headers: Content-Type",
    "Connection: close",
    "",
    text,
  ].join("\r\n");
}

function statusText(status: number) {
  switch (status) {
    case 200:
      return "OK";
    case 204:
      return "No Content";
    case 400:
      return "Bad Request";
    case 404:
      return "Not Found";
    case 405:
      return "Method Not Allowed";
    default:
      return "Internal Server Error";
  }
}

function parseHttpRequest(raw: string): HttpRequest {
  const headerEnd = raw.indexOf("\r\n\r\n");
  if (headerEnd < 0) {
    throw new Error("Malformed HTTP request: missing header terminator");
  }
  const headerText = raw.slice(0, headerEnd);
  const body = raw.slice(headerEnd + 4);
  const lines = headerText.split("\r\n");
  const [method, path] = lines[0].split(" ");
  if (!method || !path) {
    throw new Error("Malformed HTTP request line");
  }
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      headers[line.slice(0, idx).trim().toLowerCase()] = line
        .slice(idx + 1)
        .trim();
    }
  }
  return { method, path, headers, body };
}

async function readRequest(inputStream: any): Promise<string> {
  const binaryInputStream = Components.classes[
    "@mozilla.org/binaryinputstream;1"
  ].createInstance(Components.interfaces.nsIBinaryInputStream);
  binaryInputStream.setInputStream(inputStream);

  let raw = "";
  let expectedLength: number | undefined;
  const started = Date.now();

  while (Date.now() - started < 30000) {
    const available = inputStream.available();
    if (available > 0) {
      raw += binaryInputStream.readBytes(available);
      const headerEnd = raw.indexOf("\r\n\r\n");
      if (headerEnd >= 0) {
        const headerText = raw.slice(0, headerEnd);
        const match = headerText.match(/\r\ncontent-length:\s*(\d+)/i);
        expectedLength = match ? Number(match[1]) : 0;
        if (expectedLength > MAX_BODY_BYTES) {
          throw new Error(`Request body too large: ${expectedLength} bytes`);
        }
        const currentBodyLength = raw.length - headerEnd - 4;
        if (currentBodyLength >= expectedLength) {
          return raw;
        }
      }
    }
    await Zotero.Promise.delay(10);
  }

  throw new Error("Timed out reading HTTP request");
}

async function attachFileToItem(input: AttachRequest) {
  const parentKey = String(input.parentKey || "").trim();
  const filePath = String(input.filePath || "").trim();

  if (!parentKey) {
    throw new Error("parentKey is required");
  }
  if (!filePath) {
    throw new Error("filePath is required");
  }
  if (!filePath.startsWith("/")) {
    throw new Error("filePath must be an absolute local path");
  }

  const libraryID = input.libraryID || Zotero.Libraries.userLibraryID;
  const parentItem =
    Zotero.Items.getByLibraryAndKey(libraryID, parentKey) ||
    Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, parentKey);

  if (!parentItem) {
    throw new Error(`Parent item not found: ${parentKey}`);
  }
  if (!parentItem.isRegularItem()) {
    throw new Error(
      `Parent ${parentKey} is not a regular item (type: ${parentItem.itemType})`,
    );
  }

  const nsFile = Zotero.File.pathToFile(filePath);
  if (!nsFile.exists() || !nsFile.isFile()) {
    throw new Error(
      `File does not exist or is not a regular file: ${filePath}`,
    );
  }

  const attItem = await Zotero.Attachments.importFromFile({
    file: filePath,
    libraryID: parentItem.libraryID,
    parentItemID: parentItem.id,
  });

  if (input.title) {
    attItem.setField("title", String(input.title));
    await attItem.saveTx();
  }

  let importedPath: string | null = null;
  try {
    importedPath = await attItem.getFilePathAsync();
  } catch (e) {
    Zotero.debug(`[${config.addonName}] Could not resolve imported path: ${e}`);
  }

  return {
    success: true,
    data: {
      parentKey,
      parentItemID: parentItem.id,
      attachmentKey: attItem.key,
      attachmentItemID: attItem.id,
      title: attItem.getField("title") || "",
      importedPath,
      sourcePath: filePath,
      libraryID: parentItem.libraryID,
    },
    metadata: {
      extractedAt: new Date().toISOString(),
      message: `Attached ${filePath} to ${parentKey} as ${attItem.key}`,
    },
  };
}

export class LocalAttachServer {
  private serverSocket: any | null = null;
  private port = DEFAULT_PORT;

  start(port = DEFAULT_PORT) {
    if (this.serverSocket) {
      return;
    }
    this.port = port;
    this.serverSocket = Components.classes[
      "@mozilla.org/network/server-socket;1"
    ].createInstance(Components.interfaces.nsIServerSocket);

    const loopbackOnly = true;
    this.serverSocket.init(this.port, loopbackOnly, -1);
    this.serverSocket.asyncListen(this.listener);
    Zotero.debug(
      `[${config.addonName}] Local attach endpoint listening on http://127.0.0.1:${this.port}`,
    );
  }

  stop() {
    if (!this.serverSocket) {
      return;
    }
    try {
      this.serverSocket.close();
    } catch (e) {
      Zotero.debug(
        `[${config.addonName}] Error closing local attach endpoint: ${e}`,
      );
    }
    this.serverSocket = null;
  }

  private listener = {
    onSocketAccepted: async (_socket: any, transport: any) => {
      const inputStream = transport.openInputStream(0, 0, 0);
      const outputStream = transport.openOutputStream(0, 0, 0);
      try {
        const request = parseHttpRequest(await readRequest(inputStream));
        const url = new URL(request.path, `http://127.0.0.1:${this.port}`);
        let response: string;

        if (request.method === "OPTIONS") {
          response = jsonResponse(204, {});
        } else if (request.method === "GET" && url.pathname === "/ping") {
          response = jsonResponse(200, {
            ok: true,
            addon: config.addonName,
            endpoint: "local-attach",
          });
        } else if (
          request.method === "POST" &&
          url.pathname === "/attach-file-to-item"
        ) {
          const payload = JSON.parse(request.body || "{}");
          response = jsonResponse(200, await attachFileToItem(payload));
        } else {
          response = jsonResponse(404, {
            success: false,
            error: "Not found",
            endpoints: ["GET /ping", "POST /attach-file-to-item"],
          });
        }

        outputStream.write(response, response.length);
      } catch (e) {
        const response = jsonResponse(500, {
          success: false,
          error: e instanceof Error ? e.message : String(e),
        });
        outputStream.write(response, response.length);
      } finally {
        try {
          outputStream.close();
        } catch (_) {}
        try {
          inputStream.close();
        } catch (_) {}
      }
    },
    onStopListening: (_socket: any, status: number) => {
      Zotero.debug(
        `[${config.addonName}] Local attach endpoint stopped (${status})`,
      );
    },
  };
}
