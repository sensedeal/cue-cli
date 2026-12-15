import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';

import { failure, requestCueJson } from './api.js';

function isInside(root, path) {
  const name = relative(root, path);
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
}

function descriptorIdentity(details) {
  return [details.dev, details.ino, details.size, details.mtimeNs, details.ctimeNs].join(':');
}

async function fileIdentity(path) {
  const details = await stat(path, { bigint: true });
  if (!details.isFile()) throw new Error('Expected a regular file.');
  await access(path, constants.R_OK);
  return descriptorIdentity(details);
}

async function contentDigest(opened) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of opened.createReadStream()) {
    size += chunk.length;
    if (size > opened.size) return undefined;
    hash.update(chunk);
  }
  if (size === opened.size) return 'sha256:' + hash.digest('hex');
}

async function approveUpload(file, json, prepareParse) {
  const changed = () => failure(json, 2, 'local_file_changed', 'The approved file changed before registration.');
  let openAllowedFile;
  try {
    ({ openAllowedFile } = await import('@cueai/omni-reader-mcp/dist/path-security.js'));
  } catch {
    return failure(json, 1, 'local_bridge_unavailable', 'The installed Reader Bridge could not check this file.');
  }
  try {
    const { path, workspace, approvedRoot, identity } = file;
    if (!(await sameLocalSource(file))) return changed();
    // Keep access to the very handle the Bridge checks and uses for its stream.
    let handle;
    const fileSystem = {
      realpath,
      stat: candidate => stat(candidate, { bigint: true }),
      async open(candidate, flags) {
        handle = await open(candidate, flags);
        return handle;
      },
    };
    const opened = await openAllowedFile(path, { workspace, extraRoots: approvedRoot ? [approvedRoot] : [], fileSystem });
    try {
      // Match the Bridge descriptor to the file whose identity was checked before consent.
      const fingerprint = 'sha256:' + createHash('sha256').update(identity).digest('hex');
      if (opened.sourceFingerprint !== fingerprint) return changed();
      if (opened.size === 0) return failure(json, 2, 'invalid_local_file', 'Reader cannot parse an empty file.');
      try {
        await prepareParse?.();
      } catch {
        return failure(json, 1, 'local_bridge_identity_unsupported', 'Local files require an installed Reader Bridge with file identity checks and approved content digest support. Update Cue CLI to a release that includes this support.');
      }
      const sameDescriptor = async () => handle && descriptorIdentity(await handle.stat({ bigint: true })) === identity;
      if (!(await sameDescriptor())) return changed();
      const sourceDigest = await contentDigest(opened);
      if (!sourceDigest || !(await sameDescriptor()) || !(await sameLocalSource(file))) return changed();
      const metadata = {
        content_length: opened.size,
        content_type: opened.contentType,
        file_extension: opened.safeExtension,
        no_store: false,
        output: 'markdown',
      };
      return { ...file, metadata, sourceFingerprint: opened.sourceFingerprint, sourceDigest };
    } finally {
      await opened.close();
    }
  } catch (error) {
    if (error?.code === 'FILE_CHANGED_DURING_OPEN' || !(await sameLocalSource(file))) return changed();
    if (error?.code === 'SOURCE_TOO_LARGE') {
      return failure(json, 2, 'invalid_local_file', 'The local file exceeds the 256 MiB limit.');
    }
    if (error?.code === 'UNSUPPORTED_MEDIA_TYPE') {
      return failure(json, 2, 'invalid_local_file', 'Reader does not support this file type.');
    }
    return failure(json, 2, 'invalid_local_file', 'The Reader Bridge could not check this file.');
  }
}

export async function checkLocalSource(input, { cwd, json, confirmLocalFile, prepareParse }) {
  let workspace, path, identity;
  try {
    workspace = await realpath(cwd ?? process.cwd());
    path = await realpath(isAbsolute(input) ? input : workspace + sep + input);
    identity = await fileIdentity(path);
  } catch {
    return failure(json, 2, 'invalid_local_file', 'Enter the path to one readable regular file.');
  }
  const inside = isInside(workspace, path);
  if (!inside) {
    if (json || !confirmLocalFile) {
      return failure(json, 2, 'local_confirmation_required', 'Run Reader in an interactive terminal without --json to approve this file outside the current workspace.');
    }
    if (!(await confirmLocalFile(path))) {
      return failure(json, 2, 'local_permission_declined', 'Local file permission was declined.');
    }
  }
  return approveUpload({ path, workspace, identity, approvedRoot: inside ? undefined : dirname(path) }, json, prepareParse);
}

export async function sameLocalSource({ path, workspace, identity }) {
  try {
    return await realpath(workspace) === workspace && await realpath(path) === path
      && await fileIdentity(path) === identity;
  } catch {
    return false;
  }
}

export async function requestUploadReference(request, apiKey, idempotencyKey, metadata) {
  const response = await requestCueJson(request, apiKey, 'reader/uploads', { body: metadata, idempotencyKey });
  if (response.status) return response;
  const ref = response.data?.upload_ref;
  if (typeof ref !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(ref) || ref.includes(apiKey)) {
    return { status: 502, invalid: true };
  }
  return { uploadRef: ref };
}
