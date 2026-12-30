// netlify/functions/send-onboard-email.js
// Proxy to Apps Script for onboarding email drafts
// Accepts multiple attachments: [{base64, name, mimeType}]

const APPS_SCRIPT_URL =
  'https://script.google.com/macros/s/AKfycbwnaHp2828BuXKkxPMCG8CsWG5eTjPPlYWx6RI4HevUZdpfA5TaDz13vHOHtkRrUM8rDw/exec';

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body);
  } catch (e) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  // Validate required fields
  const { to, subject, htmlBody, textBody, attachments } = payload;
  if (!to || !subject) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Missing to or subject' }) };
  }

  try {
    const response = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' }, // text/plain avoids CORS preflight on Apps Script
      body: JSON.stringify({ to, subject, htmlBody, textBody, attachments }),
      redirect: 'follow',
    });

    const text = await response.text();

    let result;
    try {
      result = JSON.parse(text);
    } catch {
      // Server-side there is no CORS: a non-JSON answer is a Google error page
      // (crash, quota, authorization), so never report it as a success.
      const plain = text.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      result = { success: false, error: `Google Apps Script (HTTP ${response.status}): ${plain || 'empty response'}` };
    }

    if (!result || !result.success) {
      console.error('[send-onboard-email] draft failed:', JSON.stringify(result));
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(result),
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message }),
    };
  }
};
