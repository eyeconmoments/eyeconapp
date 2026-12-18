const { createSign } = require('crypto');

const ROOT_FOLDER_ID = '1PhAxZj3ZuYkc1VKyjdjmJBV80p-Lynuv';

async function getServiceAccountToken() {
  const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claim = Buffer.from(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  })).toString('base64url');
  const unsigned = `${header}.${claim}`;
  const sig = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const jwt = `${unsigned}.${sig}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('Service account token error: ' + JSON.stringify(data));
  return data.access_token;
}

// Find an existing folder by name under parentId, or create it.
async function getOrCreateFolder(token, name, parentId) {
  const safeName = name.replace(/[/\\?%*:|"<>]/g, '-').slice(0, 200);
  const q = `name='${safeName.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const searchData = await searchRes.json();
  if (searchData.files && searchData.files.length > 0) return searchData.files[0].id;

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: safeName, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
  });
  const folder = await createRes.json();
  if (!folder.id) throw new Error('Could not create subfolder: ' + JSON.stringify(folder));
  return folder.id;
}

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: '{"error":"Method not allowed"}' };

  try {
    const { fileName, mimeType, fileBase64, jobFolderName } = JSON.parse(event.body || '{}');
    if (!fileName || !fileBase64) return { statusCode: 400, headers, body: '{"error":"Missing fileName or fileBase64"}' };

    const token = await getServiceAccountToken();

    // If a job name is provided, place the file in a per-job subfolder.
    const targetFolderId = jobFolderName
      ? await getOrCreateFolder(token, jobFolderName, ROOT_FOLDER_ID)
      : ROOT_FOLDER_ID;

    const fileBytes = Buffer.from(fileBase64, 'base64');
    const meta = JSON.stringify({ name: fileName, parents: [targetFolderId] });
    const boundary = 'eyecon_boundary_xyz123';
    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType || 'application/octet-stream'}\r\n\r\n`
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--`);
    const body = Buffer.concat([preamble, fileBytes, epilogue]);

    const uploadRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
      }
    );

    const uploaded = await uploadRes.json();
    if (!uploaded.id) throw new Error('Drive upload failed: ' + JSON.stringify(uploaded));

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ driveFileId: uploaded.id, driveLink: uploaded.webViewLink }),
    };
  } catch (e) {
    console.error('upload-drive error:', e);
    return { statusCode: 500, headers, body: JSON.stringify({ error: e.message }) };
  }
};
