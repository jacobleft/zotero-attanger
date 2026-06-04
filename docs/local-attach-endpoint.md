# Local attach endpoint

This fork exposes a loopback-only HTTP endpoint for attaching an existing local file to an existing Zotero parent item. It is intended for automation workflows that already have a correct parent item key and need Zotero Desktop itself to create the stored attachment.

## Endpoint

Attanger starts a loopback-only server on port `23125` when Zotero loads the plugin.

### Health check

```bash
curl http://127.0.0.1:23125/ping
```

### Attach a file to an existing item

```bash
curl -sS -X POST http://127.0.0.1:23125/attach-file-to-item \
  -H 'Content-Type: application/json' \
  -d '{
    "parentKey": "PARENTKEY",
    "filePath": "/absolute/path/to/file.pdf",
    "title": "Optional attachment title"
  }'
```

The endpoint calls Zotero Desktop directly:

```ts
Zotero.Attachments.importFromFile({
  file: filePath,
  libraryID: parentItem.libraryID,
  parentItemID: parentItem.id,
});
```

## Response

On success:

```json
{
  "success": true,
  "data": {
    "parentKey": "PARENTKEY",
    "parentItemID": 123,
    "attachmentKey": "NEWATTCH",
    "attachmentItemID": 456,
    "title": "Optional attachment title",
    "importedPath": "/Volumes/Untitled/zotero/storage/NEWATTCH/file.pdf",
    "sourcePath": "/absolute/path/to/file.pdf",
    "libraryID": 1
  }
}
```

## Safety notes

- The server binds with `loopbackOnly = true`, so it is reachable only from the local machine.
- `filePath` must be an absolute path and must already exist as a regular file.
- `parentKey` must refer to an existing regular Zotero item, not an attachment or note.
- The source file is imported by Zotero; Zotero owns creation of the target storage folder.
