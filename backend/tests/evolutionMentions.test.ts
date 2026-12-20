import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTextMessagePayload, buildMediaMessagePayload } from '../src/services/evolution';

test('sendText payload: inclui mentionsEveryOne=true apenas quando ativado e omite quando false/indefinido', () => {
  const jid = '120363000000000001@g.us';

  const withMentionAll = buildTextMessagePayload(jid, 'Aviso importante!', { mentionsEveryOne: true });
  assert.equal(withMentionAll.number, jid);
  assert.equal(withMentionAll.text, 'Aviso importante!');
  assert.equal(withMentionAll.mentionsEveryOne, true);
  assert.equal('mentioned' in withMentionAll, false);

  // Crítico para Evolution API v2.3.x: NÃO enviar a chave mentionsEveryOne quando false
  const withFalse = buildTextMessagePayload(jid, 'Mensagem normal', { mentionsEveryOne: false });
  assert.equal('mentionsEveryOne' in withFalse, false);

  const withoutOptions = buildTextMessagePayload(jid, 'Mensagem padrão');
  assert.equal('mentionsEveryOne' in withoutOptions, false);

  // Preserva menções individuais (ex: boas-vindas)
  const withSingleMention = buildTextMessagePayload(jid, 'Bem-vindo!', {
    mentions: ['5585999998888@s.whatsapp.net'],
  });
  assert.equal('mentionsEveryOne' in withSingleMention, false);
  assert.deepEqual(withSingleMention.mentioned, ['5585999998888@s.whatsapp.net']);
});

test('sendMedia payload: inclui mentionsEveryOne=true apenas quando ativado para documentos, imagens e vídeos', () => {
  const jid = '120363000000000001@g.us';

  const pdfPayload = buildMediaMessagePayload(
    jid,
    'https://api.isentidos.com.br/uploads/apostila.pdf',
    'apostila.pdf',
    'Nova apostila disponível!',
    { mentionsEveryOne: true }
  );
  assert.equal(pdfPayload.mediatype, 'document');
  assert.equal(pdfPayload.mentionsEveryOne, true);
  assert.equal(pdfPayload.caption, 'Nova apostila disponível!');

  const imgPayload = buildMediaMessagePayload(
    jid,
    'https://api.isentidos.com.br/uploads/banner.png',
    'banner.png',
    'Confira o aviso!',
    { mentionsEveryOne: true }
  );
  assert.equal(imgPayload.mediatype, 'image');
  assert.equal(imgPayload.mentionsEveryOne, true);

  const withoutMentionAll = buildMediaMessagePayload(
    jid,
    'https://api.isentidos.com.br/uploads/video.mp4',
    'video.mp4',
    'Vídeo da aula',
    { mentionsEveryOne: false }
  );
  assert.equal(withoutMentionAll.mediatype, 'video');
  assert.equal('mentionsEveryOne' in withoutMentionAll, false);
});
