import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContactInsertArgs,
  getPhoneJid,
  getWhatsAppMessageJids
} from './phonebook.js';

test('prefers the WhatsApp phone-number JID over an LID', () => {
  assert.equal(
    getPhoneJid('123456789@lid', '249123456789@s.whatsapp.net'),
    '249123456789@s.whatsapp.net'
  );
});

test('routes a group message to the participant phone chat, not the group', () => {
  assert.deepEqual(
    getWhatsAppMessageJids({
      remoteJid: '12345-67890@g.us',
      participant: '987654321@lid',
      participantAlt: '249123456789@s.whatsapp.net'
    }),
    {
      chatJid: '12345-67890@g.us',
      jid: '249123456789@s.whatsapp.net',
      alternateJid: '987654321@lid',
      phoneJid: '249123456789@s.whatsapp.net',
      isGroup: true
    }
  );
});

test('resolves a group participant LID when no phone JID is available', () => {
  assert.deepEqual(
    getWhatsAppMessageJids({
      remoteJid: '12345-67890@g.us',
      participant: '987654321@lid'
    }),
    {
      chatJid: '12345-67890@g.us',
      jid: '987654321@lid',
      alternateJid: '',
      phoneJid: null,
      isGroup: true
    }
  );
});

test('keeps direct messages routed to their original chat JID', () => {
  assert.deepEqual(
    getWhatsAppMessageJids({
      remoteJid: '987654321@lid',
      remoteJidAlt: '249123456789@s.whatsapp.net'
    }),
    {
      chatJid: '987654321@lid',
      jid: '987654321@lid',
      alternateJid: '249123456789@s.whatsapp.net',
      phoneJid: '249123456789@s.whatsapp.net',
      isGroup: false
    }
  );
});

test('does not resolve group messages without a direct participant JID', () => {
  assert.equal(
    getWhatsAppMessageJids({ remoteJid: '12345-67890@g.us' }),
    null
  );
});

test('builds an Android contact form intent with the Es-prefixed profile name', () => {
  assert.deepEqual(
    buildContactInsertArgs('249123456789@s.whatsapp.net', 'Es - Student Name'),
    [
      'start',
      '-a', 'android.intent.action.INSERT',
      '-t', 'vnd.android.cursor.dir/contact',
      '--es', 'name', 'Es - Student Name',
      '--es', 'phone', '249123456789'
    ]
  );
});

test('does not build a contact intent for a LID or malformed phone number', () => {
  assert.equal(buildContactInsertArgs('123456789@lid', 'Es - Student'), null);
  assert.equal(buildContactInsertArgs('abc@s.whatsapp.net', 'Es - Student'), null);
  assert.equal(buildContactInsertArgs('249123456789@s.whatsapp.net', ''), null);
});
