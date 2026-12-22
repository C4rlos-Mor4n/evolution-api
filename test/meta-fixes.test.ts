// KRIONIX meta.7: contacts, unsupported types, per-message isolation, statuses without phoneNumber, BSUID,
// template pagination, typing indicator, and the unchanged 201 body on Meta errors.
// Run: npx tsx --test test/meta-fixes.test.ts   (payloads are fictitious, nothing is sent to Meta)
import './helpers/no-telemetry';
import '@api/server.module';

import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';
import { chatbotController } from '@api/server.module';
import { TemplateService } from '@api/services/template.service';
import { Events } from '@api/types/wa.types';
import axios from 'axios';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const PHONE_NUMBER_ID = '106540352242922';
const BSUID = 'US.13491208655302741918';
const PARENT_BSUID = 'US.ENT.11815799212886844830';

const originalEmit = chatbotController.emit;
beforeEach(() => {
  (chatbotController as any).emit = async () => {};
});
afterEach(() => {
  (chatbotController as any).emit = originalEmit;
});

function buildService(opts: { bsuid?: boolean; known?: Record<string, string> } = {}) {
  const webhooks: { event: string; data: any }[] = [];
  const updates: any[] = [];
  const errors: any[] = [];
  const warns: any[] = [];
  const posts: any[] = [];

  const svc: any = Object.create(BusinessStartupService.prototype);
  Object.defineProperty(svc, 'instanceId', { value: 'instance-test' });
  Object.defineProperty(svc, 'instance', { value: { name: 'inst' } });
  Object.defineProperty(svc, 'localChatwoot', { value: {} });
  Object.defineProperty(svc, 'localSettings', { value: {} });
  Object.defineProperty(svc, 'logger', {
    value: {
      error: (e: any) => errors.push(e),
      warn: (w: any) => warns.push(w),
      log: () => {},
      verbose: () => {},
      info: () => {},
    },
    writable: true,
  });
  svc.token = 'token';
  svc.number = PHONE_NUMBER_ID;
  svc.configService = { get: () => ({ ENABLED: false, ENABLE: false, BSUID_ENABLED: opts.bsuid === true }) };
  svc.findSettings = async () => ({});
  svc.sendDataWebhook = (event: string, data: any) => webhooks.push({ event, data });
  svc.post = async (content: any) => {
    posts.push(content);
    return { messaging_product: 'whatsapp', messages: [{ id: `wamid.OUT${posts.length}` }] };
  };
  const known = opts.known ?? {};
  svc.prismaRepository = {
    message: {
      create: async () => ({}),
      findFirst: async ({ where }: any) =>
        known[where.key.equals]
          ? { id: `db-${where.key.equals}`, webhookUrl: null, key: { remoteJid: known[where.key.equals] } }
          : null,
    },
    messageUpdate: { create: async ({ data }: any) => updates.push(data) },
    contact: { findFirst: async () => null, create: async () => ({}), updateMany: async () => ({}) },
  };

  return { svc, webhooks, updates, errors, warns, posts };
}

const upserts = (w: { event: string; data: any }[]) =>
  w.filter((x) => x.event === Events.MESSAGES_UPSERT).map((x) => x.data);
const statusUpdates = (w: { event: string; data: any }[]) =>
  w.filter((x) => x.event === Events.MESSAGES_UPDATE).map((x) => x.data);

const value = (extra: any) => ({ messaging_product: 'whatsapp', metadata: { phone_number_id: PHONE_NUMBER_ID }, ...extra });

describe('meta.7 inbound messages', () => {
  it('several shared contacts arrive as contactsArrayMessage', async () => {
    const t = buildService();
    await t.svc.eventHandler(
      value({
        contacts: [{ profile: { name: 'Ana' }, wa_id: '15550000001' }],
        messages: [
          {
            from: '15550000001',
            id: 'wamid.CONTACTS',
            timestamp: '1700000000',
            type: 'contacts',
            contacts: [
              { name: { formatted_name: 'Juan Perez' }, phones: [{ phone: '+1 555 000 0002', wa_id: '15550000002' }] },
              { name: { formatted_name: 'Maria Lopez' }, phones: [{ phone: '+1 555 000 0003' }] },
            ],
          },
        ],
      }),
    );

    assert.deepEqual(t.errors, []);
    const [msg] = upserts(t.webhooks);
    assert.equal(msg.messageType, 'contactMessage');
    const arr = msg.message.contactsArrayMessage;
    assert.equal(arr.displayName, '2 contacts');
    assert.deepEqual(
      arr.contacts.map((c: any) => c.displayName),
      ['Juan Perez', 'Maria Lopez'],
    );
    assert.match(arr.contacts[0].vcard, /item1\.TEL;waid=15550000002:\+1 555 000 0002/);
  });

  it('a single contact stays contactMessage and one without phones does not fail', async () => {
    const t = buildService();
    await t.svc.eventHandler(
      value({
        contacts: [{ profile: { name: 'Ana' }, wa_id: '15550000001' }],
        messages: [
          {
            from: '15550000001',
            id: 'wamid.NOPHONE',
            timestamp: '1700000000',
            type: 'contacts',
            contacts: [{ name: { formatted_name: 'Solo Email' }, emails: [{ email: 'a@example.com' }] }],
          },
        ],
      }),
    );

    assert.deepEqual(t.errors, []);
    const [msg] = upserts(t.webhooks);
    assert.equal(msg.message.contactMessage.displayName, 'Solo Email');
    assert.doesNotMatch(msg.message.contactMessage.vcard, /TEL/);
    assert.match(msg.message.contactMessage.vcard, /END:VCARD$/);
  });

  it('a broken message in the middle of a batch does not stop the others and logs only id/type', async () => {
    const t = buildService();
    await t.svc.eventHandler(
      value({
        contacts: [{ profile: { name: 'Ana' }, wa_id: '15550000001' }],
        messages: [
          { from: '15550000001', id: 'wamid.A', timestamp: '1', type: 'text', text: { body: 'hola' } },
          // interactive without its button_reply object: the builder throws
          { from: '15550000001', id: 'wamid.BAD', timestamp: '2', type: 'interactive', interactive: { type: 'button_reply' } },
          { from: '15550000001', id: 'wamid.C', timestamp: '3', type: 'text', text: { body: 'chao' } },
        ],
      }),
    );

    assert.deepEqual(
      upserts(t.webhooks).map((m) => m.key.id),
      ['wamid.A', 'wamid.C'],
    );
    assert.equal(t.errors.length, 1);
    const logged = JSON.stringify(t.errors[0]);
    assert.match(logged, /wamid\.BAD/);
    assert.match(logged, /interactive/);
    assert.doesNotMatch(logged, /15550000001/);
  });

  it('unsupported and order are forwarded as unsupportedMessage; system and request_welcome are not', async () => {
    const t = buildService();
    await t.svc.eventHandler(
      value({
        contacts: [{ profile: { name: 'Ana' }, wa_id: '15550000001' }],
        messages: [
          { from: '15550000001', id: 'wamid.U', timestamp: '1', type: 'unsupported', errors: [{ code: 131051 }] },
          { from: '15550000001', id: 'wamid.O', timestamp: '2', type: 'order', order: { catalog_id: 'x' } },
          { from: '15550000001', id: 'wamid.S', timestamp: '3', type: 'system', system: { body: 'x' } },
          { from: '15550000001', id: 'wamid.W', timestamp: '4', type: 'request_welcome' },
        ],
      }),
    );

    const msgs = upserts(t.webhooks);
    assert.deepEqual(
      msgs.map((m) => [m.key.id, m.key.remoteJid, m.messageType, m.message.unsupportedMessage.type]),
      [
        ['wamid.U', '15550000001@s.whatsapp.net', 'unsupportedMessage', 'unsupported'],
        ['wamid.O', '15550000001@s.whatsapp.net', 'unsupportedMessage', 'order'],
      ],
    );
    assert.equal(msgs[0].key.fromMe, false);
  });
});

describe('meta.7 BSUID', () => {
  const bsuidOnly = () =>
    value({
      contacts: [{ profile: { name: 'Pablo', username: '@pablomorales' }, user_id: BSUID }],
      messages: [{ from_user_id: BSUID, id: 'wamid.BSUID', timestamp: '1', type: 'text', text: { body: 'hola' } }],
    });

  it('off (default): a message without phone is skipped with a warning, no exception', async () => {
    const t = buildService({ bsuid: false });
    await t.svc.eventHandler(bsuidOnly());

    assert.deepEqual(t.errors, []);
    assert.equal(upserts(t.webhooks).length, 0);
    assert.equal(t.warns.length, 1);
    assert.match(String(t.warns[0]), /wamid\.BSUID/);
    assert.doesNotMatch(String(t.warns[0]), /13491208655302741918/);
  });

  it('on: remoteJid is <BSUID>@bsuid with fromUserId and username', async () => {
    const t = buildService({ bsuid: true });
    await t.svc.eventHandler(bsuidOnly());

    assert.deepEqual(t.errors, []);
    const [msg] = upserts(t.webhooks);
    assert.equal(msg.key.remoteJid, `${BSUID}@bsuid`);
    assert.equal(msg.fromUserId, BSUID);
    assert.equal(msg.username, '@pablomorales');
    assert.equal(msg.pushName, 'Pablo');
  });

  it('with phone: remoteJid stays the phone and fromUserId is always added', async () => {
    const t = buildService({ bsuid: false });
    await t.svc.eventHandler(
      value({
        contacts: [{ profile: { name: 'Ana' }, wa_id: '15550000001', user_id: BSUID }],
        messages: [
          { from: '15550000001', from_user_id: BSUID, id: 'wamid.P', timestamp: '1', type: 'text', text: { body: 'x' } },
        ],
      }),
    );

    const [msg] = upserts(t.webhooks);
    assert.equal(msg.key.remoteJid, '15550000001@s.whatsapp.net');
    assert.equal(msg.fromUserId, BSUID);
  });

  it('send: a BSUID (with or without @bsuid, parent too) goes in recipient untouched; phones keep to', async () => {
    const t = buildService();
    const sent1 = await t.svc.textMessage({ number: `${BSUID}@bsuid`, text: 'a' });
    await t.svc.textMessage({ number: PARENT_BSUID, text: 'b' });
    await t.svc.textMessage({ number: '+1 (555) 000-0001', text: 'c' });

    assert.equal(t.posts[0].recipient, BSUID);
    assert.equal('to' in t.posts[0], false);
    assert.equal(t.posts[1].recipient, PARENT_BSUID);
    assert.equal(t.posts[2].to, '15550000001');
    assert.equal('recipient' in t.posts[2], false);
    assert.equal(sent1.key.remoteJid, `${BSUID}@bsuid`);
  });

  it('send template to a BSUID passes Meta error 131062 through unchanged', async () => {
    const t = buildService();
    const metaError = {
      message: '(#131062) Business-scoped User ID (BSUID) recipients are not supported for this message.',
      type: 'OAuthException',
      code: 131062,
      fbtrace_id: 'AbCdEf',
    };
    t.svc.post = async (content: any) => {
      t.posts.push(content);
      return metaError;
    };
    const res = await t.svc.templateMessage({ number: BSUID, name: 'otp', language: 'es' });
    assert.equal(t.posts[0].recipient, BSUID);
    assert.equal(res, metaError);
  });
});

describe('meta.7 statuses', () => {
  it('never uses the shared phoneNumber; falls back to recipient_user_id or the stored message', async () => {
    const t = buildService({ known: { 'wamid.STORED': '15550000009@s.whatsapp.net' } });
    t.svc.phoneNumber = '15550000777@s.whatsapp.net'; // another contact's chat from a concurrent webhook

    await t.svc.eventHandler(
      value({
        statuses: [
          { id: 'wamid.UNKNOWN', status: 'delivered', timestamp: '1' },
          { id: 'wamid.BS', status: 'read', timestamp: '2', recipient_user_id: BSUID },
          { id: 'wamid.STORED', status: 'read', timestamp: '3' },
        ],
      }),
    );

    assert.deepEqual(t.errors, []);
    const ups = statusUpdates(t.webhooks);
    assert.deepEqual(
      ups.map((u) => [u.keyId, u.remoteJid, u.status]),
      [
        ['wamid.UNKNOWN', undefined, 'DELIVERED'],
        ['wamid.BS', `${BSUID}@bsuid`, 'READ'],
        ['wamid.STORED', '15550000009@s.whatsapp.net', 'READ'],
      ],
    );
    assert.equal(ups[1].recipientUserId, BSUID);
    assert.ok(!JSON.stringify(ups).includes('15550000777'));
    assert.deepEqual(
      t.updates.map((u) => [u.keyId, u.remoteJid]),
      [['wamid.STORED', '15550000009@s.whatsapp.net']],
    );
  });
});

describe('meta.7 outbound contract (unchanged)', () => {
  it('a Meta rejection still resolves with the exact Meta error body and no key (201 to the client)', async () => {
    const t = buildService();
    const metaError = {
      message: '(#131030) Recipient phone number not in allowed list',
      type: 'OAuthException',
      code: 131030,
      error_subcode: 2494010,
      error_data: { messaging_product: 'whatsapp', details: 'Recipient phone number not in allowed list' },
      fbtrace_id: 'A1b2C3',
    };
    t.svc.post = async () => ({ ...metaError, error_data: { ...metaError.error_data } });

    const res = await t.svc.textMessage({ number: '15550000001', text: 'x' });
    assert.deepEqual(res, metaError);
    assert.equal(res.key, undefined);
    assert.equal(upserts(t.webhooks).length, 0);
  });
});

describe('meta.7 markMessageAsRead', () => {
  it('typing_indicator only when typingIndicator is true', async () => {
    const t = buildService();
    t.svc.post = async (content: any) => {
      t.posts.push(content);
      return { success: true };
    };
    await t.svc.markMessageAsRead({ readMessages: [{ id: 'wamid.R1', remoteJid: 'x', fromMe: false }] });
    await t.svc.markMessageAsRead({
      readMessages: [{ id: 'wamid.R2', remoteJid: 'x', fromMe: false }],
      typingIndicator: true,
    });

    assert.deepEqual(t.posts[0], { messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.R1' });
    assert.deepEqual(t.posts[1].typing_indicator, { type: 'text' });
  });
});

describe('meta.7 template/find', () => {
  const originalGet = axios.get;
  afterEach(() => {
    (axios as any).get = originalGet;
  });

  const buildTemplates = () =>
    new TemplateService(
      { waInstances: { inst: { instance: { businessId: 'WABA1', token: 't' } } } } as any,
      {} as any,
      { get: () => ({ URL: 'https://graph.example', VERSION: 'v99.0' }) } as any,
    );

  it('follows paging.cursors.after across pages and returns one flat array', async () => {
    const calls: any[] = [];
    const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ name: `tpl_${from + i}` }));
    (axios as any).get = async (_url: string, cfg: any) => {
      calls.push(cfg.params);
      if (!cfg.params.after) {
        return { data: { data: page(25, 0), paging: { cursors: { after: 'C1' }, next: 'https://next' } } };
      }
      return { data: { data: page(10, 25), paging: { cursors: { after: 'C2' } } } };
    };

    const svc = buildTemplates();
    (svc as any).logger = { error: () => {} };
    const result = await svc.find({ instanceName: 'inst' } as any);

    assert.equal(result.length, 35);
    assert.equal(result[34].name, 'tpl_34');
    assert.equal(calls[1].after, 'C1');
  });

  it('a Meta error is a real error, never undefined or a partial list', async () => {
    (axios as any).get = async (_url: string, cfg: any) => {
      if (!cfg.params.after) {
        return { data: { data: [{ name: 'a' }], paging: { cursors: { after: 'C1' }, next: 'https://next' } } };
      }
      const err: any = new Error('Request failed with status code 400');
      err.response = { data: { error: { message: 'Invalid OAuth access token', code: 190, type: 'OAuthException' } } };
      throw err;
    };

    const svc = buildTemplates();
    (svc as any).logger = { error: () => {} };
    await assert.rejects(svc.find({ instanceName: 'inst' } as any), (e: any) => e.template?.code === 190);
  });
});
