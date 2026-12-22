import { CloudCallAction, CloudCallActionDto, CloudCallSettingsDto } from '@api/dto/call.dto';
import { NumberBusiness, ReadMessageDto } from '@api/dto/chat.dto';
import {
  ContactMessage,
  MediaMessage,
  Options,
  SendAudioDto,
  SendButtonsDto,
  SendContactDto,
  SendListDto,
  SendLocationDto,
  SendMediaDto,
  SendReactionDto,
  SendTemplateDto,
  SendTextDto,
} from '@api/dto/sendMessage.dto';
import * as s3Service from '@api/integrations/storage/s3/libs/minio.server';
import { ProviderFiles } from '@api/provider/sessions';
import { PrismaRepository } from '@api/repository/repository.service';
import { chatbotController } from '@api/server.module';
import { CacheService } from '@api/services/cache.service';
import { ChannelStartupService } from '@api/services/channel.service';
import { Events, wa } from '@api/types/wa.types';
import { AudioConverter, Chatwoot, ConfigService, Database, Openai, S3, WaBusiness } from '@config/env.config';
import { BadRequestException, InternalServerErrorException } from '@exceptions';
import { createJid } from '@utils/createJid';
import { status } from '@utils/renderStatus';
import { sendTelemetry } from '@utils/sendTelemetry';
import axios from 'axios';
import { arrayUnique, isURL } from 'class-validator';
import EventEmitter2 from 'eventemitter2';
import FormData from 'form-data';
import mimeTypes from 'mime-types';
import { join } from 'path';

import { bsuidJid, parseBsuid } from './meta.bsuid';

export class BusinessStartupService extends ChannelStartupService {
  constructor(
    public readonly configService: ConfigService,
    public readonly eventEmitter: EventEmitter2,
    public readonly prismaRepository: PrismaRepository,
    public readonly cache: CacheService,
    public readonly chatwootCache: CacheService,
    public readonly baileysCache: CacheService,
    private readonly providerFiles: ProviderFiles,
  ) {
    super(configService, eventEmitter, prismaRepository, chatwootCache);
  }

  public stateConnection: wa.StateConnection = { state: 'open' };

  public phoneNumber: string;
  public mobile: boolean;

  public get connectionStatus() {
    return this.stateConnection;
  }

  public async closeClient() {
    this.stateConnection = { state: 'close' };
  }

  public get qrCode(): wa.QrCode {
    return {
      pairingCode: this.instance.qrcode?.pairingCode,
      code: this.instance.qrcode?.code,
      base64: this.instance.qrcode?.base64,
      count: this.instance.qrcode?.count,
    };
  }

  public async logoutInstance() {
    await this.closeClient();
  }

  private isMediaMessage(message: any) {
    return message.document || message.image || message.audio || message.video;
  }

  private async post(message: any, params: string) {
    try {
      let urlServer = this.configService.get<WaBusiness>('WA_BUSINESS').URL;
      const version = this.configService.get<WaBusiness>('WA_BUSINESS').VERSION;
      urlServer = `${urlServer}/${version}/${this.number}/${params}`;
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` };
      const result = await axios.post(urlServer, message, { headers });
      return result.data;
    } catch (e) {
      return e.response?.data?.error;
    }
  }

  public async profilePicture(number: string) {
    const jid = createJid(number);

    return {
      wuid: jid,
      profilePictureUrl: null,
    };
  }

  public async getProfileName() {
    return null;
  }

  public async profilePictureUrl() {
    return null;
  }

  public async getProfileStatus() {
    return null;
  }

  public async setWhatsappBusinessProfile(data: NumberBusiness): Promise<any> {
    const content = {
      messaging_product: 'whatsapp',
      about: data.about,
      address: data.address,
      description: data.description,
      vertical: data.vertical,
      email: data.email,
      websites: data.websites,
      profile_picture_handle: data.profilehandle,
    };
    return await this.post(content, 'whatsapp_business_profile');
  }

  public async connectToWhatsapp(data?: any): Promise<any> {
    if (!data) return;

    const content = data.entry[0].changes[0].value;

    try {
      this.loadChatwoot();

      // Kept for compatibility only. The remoteJid of each message/status is derived from the event itself:
      // this field is shared by concurrent webhooks and was read after an await, so messages could be
      // attributed to another contact's chat.
      const eventJid = content.messages?.[0]?.from ?? content.statuses?.[0]?.recipient_id;
      if (eventJid) {
        this.phoneNumber = createJid(eventJid);
      }

      await this.eventHandler(content);
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException(error?.toString());
    }
  }

  private normalizePhoneNumber(value: unknown) {
    return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\D/g, '') : '';
  }

  private bsuidEnabled() {
    return this.configService.get<WaBusiness>('WA_BUSINESS')?.BSUID_ENABLED === true;
  }

  // Meta addressing for an outbound message: a BSUID (with or without @bsuid) goes untouched in
  // `recipient`, anything else is a phone number in `to` (unchanged behaviour).
  private metaDestination(number: string): { to: string } | { recipient: string } {
    const bsuid = parseBsuid(number);
    return bsuid ? { recipient: bsuid } : { to: number.replace(/\D/g, '') };
  }

  private outboundRemoteJid(number: string) {
    const bsuid = parseBsuid(number);
    return bsuid ? bsuidJid(bsuid) : createJid(number);
  }

  // Identity fields Meta sends next to (or instead of) the phone number. Added to webhooks only: they are
  // not columns of the Message table.
  private inboundIdentity(message: any, contact: any) {
    const fromUserId = message?.from_user_id ?? contact?.user_id;
    const username = contact?.profile?.username;
    return {
      ...(fromUserId ? { fromUserId: String(fromUserId) } : {}),
      ...(username ? { username: String(username) } : {}),
    };
  }

  // Statuses are delivery receipts for messages we sent, unless the recipient is our own number
  // (from upstream develop, #2514).
  private isCloudApiStatusFromMe(item: any, received: any) {
    const recipient = this.normalizePhoneNumber(item?.recipient_id);
    if (!recipient) return true;

    const displayPhone = this.normalizePhoneNumber(received?.metadata?.display_phone_number);
    const phoneNumberId = this.normalizePhoneNumber(received?.metadata?.phone_number_id);

    return recipient !== displayPhone && recipient !== phoneNumberId;
  }

  private async downloadMediaMessage(message: any) {
    try {
      const id = message[message.type].id;
      let urlServer = this.configService.get<WaBusiness>('WA_BUSINESS').URL;
      const version = this.configService.get<WaBusiness>('WA_BUSINESS').VERSION;
      urlServer = `${urlServer}/${version}/${id}`;
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` };

      // Primeiro, obtenha a URL do arquivo
      let result = await axios.get(urlServer, { headers });

      // Depois, baixe o arquivo usando a URL retornada
      result = await axios.get(result.data.url, {
        headers: { Authorization: `Bearer ${this.token}` }, // Use apenas o token de autorização para download
        responseType: 'arraybuffer',
      });

      return result.data;
    } catch (e) {
      this.logger.error(`Error downloading media: ${e}`);
      throw e;
    }
  }

  private messageMediaJson(received: any) {
    const message = received.messages[0];
    let content: any = message.type + 'Message';
    content = { [content]: message[message.type] };
    if (message.context) {
      content = { ...content, contextInfo: { stanzaId: message.context.id } };
    }
    return content;
  }

  private messageAudioJson(received: any) {
    const message = received.messages[0];
    let content: any = {
      audioMessage: {
        ...message.audio,
        ptt: message.audio.voice || false, // Define se é mensagem de voz
      },
    };
    if (message.context) {
      content = { ...content, contextInfo: { stanzaId: message.context.id } };
    }
    return content;
  }

  private messageInteractiveJson(received: any) {
    const message = received.messages[0];
    let content: any = { conversation: message.interactive[message.interactive.type].title };
    message.context ? (content = { ...content, contextInfo: { stanzaId: message.context.id } }) : content;
    return content;
  }

  private messageButtonJson(received: any) {
    const message = received.messages[0];
    let content: any = { conversation: received.messages[0].button?.text };
    message.context ? (content = { ...content, contextInfo: { stanzaId: message.context.id } }) : content;
    return content;
  }

  private messageReactionJson(received: any) {
    const message = received.messages[0];
    let content: any = {
      reactionMessage: {
        key: {
          id: message.reaction.message_id,
        },
        text: message.reaction.emoji,
      },
    };
    message.context ? (content = { ...content, contextInfo: { stanzaId: message.context.id } }) : content;
    return content;
  }

  private messageTextJson(received: any) {
    // Verificar que received y received.messages existen
    if (!received || !received.messages || received.messages.length === 0) {
      this.logger.error('Error: received object or messages array is undefined or empty');
      return null;
    }

    const message = received.messages[0];
    let content: any;

    // Verificar si es un mensaje de tipo sticker, location u otro tipo que no tiene text
    if (!message.text) {
      // Si no hay texto, manejamos diferente según el tipo de mensaje
      if (message.type === 'sticker') {
        content = { stickerMessage: {} };
      } else if (message.type === 'location') {
        content = {
          locationMessage: {
            degreesLatitude: message.location?.latitude,
            degreesLongitude: message.location?.longitude,
            name: message.location?.name,
            address: message.location?.address,
          },
        };
      } else {
        // Para otros tipos de mensajes sin texto, creamos un contenido genérico
        this.logger.log(`Mensaje de tipo ${message.type} sin campo text`);
        content = { [message.type + 'Message']: message[message.type] || {} };
      }

      // Añadir contexto si existe
      if (message.context) {
        content = { ...content, contextInfo: { stanzaId: message.context.id } };
      }

      return content;
    }

    // Si el mensaje tiene texto, procesamos normalmente
    if (!received.metadata || !received.metadata.phone_number_id) {
      this.logger.error('Error: metadata or phone_number_id is undefined');
      return null;
    }

    if (message.from === received.metadata.phone_number_id) {
      content = {
        extendedTextMessage: { text: message.text.body },
      };
      if (message.context) {
        content = { ...content, contextInfo: { stanzaId: message.context.id } };
      }
    } else {
      content = { conversation: message.text.body };
      if (message.context) {
        content = { ...content, contextInfo: { stanzaId: message.context.id } };
      }
    }

    return content;
  }

  private messageLocationJson(received: any) {
    const message = received.messages[0];
    let content: any = {
      locationMessage: {
        degreesLatitude: message.location.latitude,
        degreesLongitude: message.location.longitude,
        name: message.location?.name,
        address: message.location?.address,
      },
    };
    message.context ? (content = { ...content, contextInfo: { stanzaId: message.context.id } }) : content;
    return content;
  }

  private messageContactsJson(received: any) {
    const message = received.messages[0];
    let content: any = {};

    const vcard = (contact: any) => {
      let result =
        'BEGIN:VCARD\n' +
        'VERSION:3.0\n' +
        `N:${contact?.name?.formatted_name ?? ''}\n` +
        `FN:${contact?.name?.formatted_name ?? ''}\n`;

      if (contact?.org) {
        result += `ORG:${contact.org.company};\n`;
      }

      if (contact?.emails?.[0]) {
        result += `EMAIL:${contact.emails[0].email}\n`;
      }

      if (contact?.urls?.[0]) {
        result += `URL:${contact.urls[0].url}\n`;
      }

      // A shared contact may come without "phones" (only name/email/url): keep the card, skip the TEL line
      const phone = contact?.phones?.[0];
      if (phone && (phone.phone || phone.wa_id)) {
        if (!phone.wa_id) {
          phone.wa_id = createJid(phone.phone);
        }

        result += `item1.TEL;waid=${phone.wa_id}:${phone.phone ?? phone.wa_id}\n` + 'item1.X-ABLabel:Celular\n';
      }

      result += 'END:VCARD';

      return result;
    };

    const contacts: any[] = Array.isArray(message.contacts) ? message.contacts : [];

    if (contacts.length === 1) {
      content.contactMessage = {
        displayName: contacts[0]?.name?.formatted_name,
        vcard: vcard(contacts[0]),
      };
    } else {
      content.contactsArrayMessage = {
        displayName: `${contacts.length} contacts`,
        contacts: contacts.map((contact) => {
          return {
            displayName: contact?.name?.formatted_name,
            vcard: vcard(contact),
          };
        }),
      };
    }
    message.context ? (content = { ...content, contextInfo: { stanzaId: message.context.id } }) : content;
    return content;
  }

  private renderMessageType(type: string) {
    let messageType: string;

    switch (type) {
      case 'text':
        messageType = 'conversation';
        break;
      case 'image':
        messageType = 'imageMessage';
        break;
      case 'video':
        messageType = 'videoMessage';
        break;
      case 'audio':
        messageType = 'audioMessage';
        break;
      case 'document':
        messageType = 'documentMessage';
        break;
      case 'template':
        messageType = 'conversation';
        break;
      case 'location':
        messageType = 'locationMessage';
        break;
      case 'sticker':
        messageType = 'stickerMessage';
        break;
      default:
        messageType = 'conversation';
        break;
    }

    return messageType;
  }

  protected async messageHandle(received: any, database: Database, settings: any) {
    try {
      let messageRaw: any;
      let pushName: any;
      // Meta may send contacts without `profile` (e.g. on status webhooks); see upstream #2514 / #2573
      const incomingContact = received?.contacts?.[0];

      if (incomingContact) {
        pushName = incomingContact?.profile?.name ?? incomingContact?.name ?? incomingContact?.wa_id ?? undefined;
      }

      if (received.messages) {
        const message = received.messages[0]; // Añadir esta línea para definir message
        const identity = this.inboundIdentity(message, incomingContact);

        let remoteJid: string;
        const bsuid = parseBsuid(identity.fromUserId);
        if (message.from) {
          remoteJid = createJid(String(message.from));
        } else if (bsuid && this.bsuidEnabled()) {
          remoteJid = bsuidJid(bsuid);
        } else {
          // User without a shared phone number (BSUID) while WA_BUSINESS_BSUID_ENABLED is off: skip it, but
          // leave a countable trace (message id and type only, no identifiers or content).
          this.logger.warn(
            `Cloud API message without phone number skipped (WA_BUSINESS_BSUID_ENABLED=false): id=${message.id} type=${message.type}`,
          );
          return;
        }

        const key = {
          id: message.id,
          remoteJid,
          fromMe: message.from === received.metadata.phone_number_id,
        };

        if (message.type === 'sticker') {
          this.logger.log('Procesando mensaje de tipo sticker');
          messageRaw = {
            key,
            pushName,
            message: {
              stickerMessage: message.sticker || {},
            },
            messageType: 'stickerMessage',
            messageTimestamp: parseInt(message.timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };
        } else if (message.type === 'unsupported' || message.type === 'order') {
          messageRaw = {
            key,
            pushName,
            message: { unsupportedMessage: { type: message.type } },
            messageType: 'unsupportedMessage',
            messageTimestamp: parseInt(message.timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };
        } else if (this.isMediaMessage(message)) {
          const messageContent =
            message.type === 'audio' ? this.messageAudioJson(received) : this.messageMediaJson(received);

          messageRaw = {
            key,
            pushName,
            message: messageContent,
            contextInfo: messageContent?.contextInfo,
            messageType: this.renderMessageType(received.messages[0].type),
            messageTimestamp: parseInt(received.messages[0].timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };

          if (this.configService.get<S3>('S3').ENABLE) {
            try {
              const message: any = received;

              // Verificação adicional para garantir que há conteúdo de mídia real
              const hasRealMedia = this.hasValidMediaContent(messageRaw);

              if (!hasRealMedia) {
                this.logger.warn('Message detected as media but contains no valid media content');
              } else {
                const id = message.messages[0][message.messages[0].type].id;
                let urlServer = this.configService.get<WaBusiness>('WA_BUSINESS').URL;
                const version = this.configService.get<WaBusiness>('WA_BUSINESS').VERSION;
                urlServer = `${urlServer}/${version}/${id}`;
                const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` };
                const result = await axios.get(urlServer, { headers });

                const buffer = await axios.get(result.data.url, {
                  headers: { Authorization: `Bearer ${this.token}` }, // Use apenas o token de autorização para download
                  responseType: 'arraybuffer',
                });

                let mediaType;

                if (message.messages[0].document) {
                  mediaType = 'document';
                } else if (message.messages[0].image) {
                  mediaType = 'image';
                } else if (message.messages[0].audio) {
                  mediaType = 'audio';
                } else {
                  mediaType = 'video';
                }

                if (mediaType == 'video' && !this.configService.get<S3>('S3').SAVE_VIDEO) {
                  this.logger?.info?.('Video upload attempted but is disabled by configuration.');
                  return {
                    success: false,
                    message:
                      'Video upload is currently disabled. Please contact support if you need this feature enabled.',
                  };
                }

                const mimetype = result.data?.mime_type || result.headers['content-type'];

                const contentDisposition = result.headers['content-disposition'];
                let fileName = `${message.messages[0].id}.${mimetype.split('/')[1]}`;
                if (contentDisposition) {
                  const match = contentDisposition.match(/filename="(.+?)"/);
                  if (match) {
                    fileName = match[1];
                  }
                }

                // Para áudio, garantir extensão correta baseada no mimetype
                if (mediaType === 'audio') {
                  if (mimetype.includes('ogg')) {
                    fileName = `${message.messages[0].id}.ogg`;
                  } else if (mimetype.includes('mp3')) {
                    fileName = `${message.messages[0].id}.mp3`;
                  } else if (mimetype.includes('m4a')) {
                    fileName = `${message.messages[0].id}.m4a`;
                  }
                }

                const size = result.headers['content-length'] || buffer.data.byteLength;

                const fullName = join(`${this.instance.id}`, key.remoteJid, mediaType, fileName);

                await s3Service.uploadFile(fullName, buffer.data, size, {
                  'Content-Type': mimetype,
                });

                const createdMessage = await this.prismaRepository.message.create({
                  data: messageRaw,
                });

                await this.prismaRepository.media.create({
                  data: {
                    messageId: createdMessage.id,
                    instanceId: this.instanceId,
                    type: mediaType,
                    fileName: fullName,
                    mimetype,
                  },
                });

                const mediaUrl = await s3Service.getObjectUrl(fullName);

                messageRaw.message.mediaUrl = mediaUrl;
                if (this.localWebhook.enabled && this.localWebhook.webhookBase64) {
                  messageRaw.message.base64 = buffer.data.toString('base64');
                }

                // Processar OpenAI speech-to-text para áudio após o mediaUrl estar disponível
                if (this.configService.get<Openai>('OPENAI').ENABLED && mediaType === 'audio') {
                  const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
                    where: {
                      instanceId: this.instanceId,
                    },
                    include: {
                      OpenaiCreds: true,
                    },
                  });

                  if (
                    openAiDefaultSettings &&
                    openAiDefaultSettings.openaiCredsId &&
                    openAiDefaultSettings.speechToText
                  ) {
                    try {
                      messageRaw.message.speechToText = `[audio] ${await this.openaiService.speechToText(
                        openAiDefaultSettings.OpenaiCreds,
                        {
                          message: {
                            mediaUrl: messageRaw.message.mediaUrl,
                            ...messageRaw,
                          },
                        },
                      )}`;
                    } catch (speechError) {
                      this.logger.error(`Error processing speech-to-text: ${speechError}`);
                    }
                  }
                }
              }
            } catch (error) {
              this.logger.error(['Error on upload file to minio', error?.message, error?.stack]);
            }
          } else {
            if (this.localWebhook.enabled && this.localWebhook.webhookBase64) {
              const buffer = await this.downloadMediaMessage(received?.messages[0]);
              messageRaw.message.base64 = buffer.toString('base64');
            }

            // Processar OpenAI speech-to-text para áudio mesmo sem S3
            if (this.configService.get<Openai>('OPENAI').ENABLED && message.type === 'audio') {
              let openAiBase64 = messageRaw.message.base64;
              if (!openAiBase64) {
                const buffer = await this.downloadMediaMessage(received?.messages[0]);
                openAiBase64 = buffer.toString('base64');
              }

              const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
                where: {
                  instanceId: this.instanceId,
                },
                include: {
                  OpenaiCreds: true,
                },
              });

              if (openAiDefaultSettings && openAiDefaultSettings.openaiCredsId && openAiDefaultSettings.speechToText) {
                try {
                  messageRaw.message.speechToText = `[audio] ${await this.openaiService.speechToText(
                    openAiDefaultSettings.OpenaiCreds,
                    {
                      message: {
                        base64: openAiBase64,
                        ...messageRaw,
                      },
                    },
                  )}`;
                } catch (speechError) {
                  this.logger.error(`Error processing speech-to-text: ${speechError}`);
                }
              }
            }
          }
        } else if (received?.messages[0].interactive) {
          messageRaw = {
            key,
            pushName,
            message: {
              ...this.messageInteractiveJson(received),
            },
            contextInfo: this.messageInteractiveJson(received)?.contextInfo,
            messageType: 'interactiveMessage',
            messageTimestamp: parseInt(received.messages[0].timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };
        } else if (received?.messages[0].button) {
          messageRaw = {
            key,
            pushName,
            message: {
              ...this.messageButtonJson(received),
            },
            contextInfo: this.messageButtonJson(received)?.contextInfo,
            messageType: 'buttonMessage',
            messageTimestamp: parseInt(received.messages[0].timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };
        } else if (received?.messages[0].reaction) {
          messageRaw = {
            key,
            pushName,
            message: {
              ...this.messageReactionJson(received),
            },
            contextInfo: this.messageReactionJson(received)?.contextInfo,
            messageType: 'reactionMessage',
            messageTimestamp: parseInt(received.messages[0].timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };
        } else if (received?.messages[0].contacts) {
          messageRaw = {
            key,
            pushName,
            message: {
              ...this.messageContactsJson(received),
            },
            contextInfo: this.messageContactsJson(received)?.contextInfo,
            messageType: 'contactMessage',
            messageTimestamp: parseInt(received.messages[0].timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };
        } else {
          messageRaw = {
            key,
            pushName,
            message: this.messageTextJson(received),
            contextInfo: this.messageTextJson(received)?.contextInfo,
            messageType: this.renderMessageType(received.messages[0].type),
            messageTimestamp: parseInt(received.messages[0].timestamp) as number,
            source: 'unknown',
            instanceId: this.instanceId,
          };
        }

        if (this.localSettings.readMessages) {
          // await this.client.readMessages([received.key]);
        }

        this.logger.log(messageRaw);

        sendTelemetry(`received.message.${messageRaw.messageType ?? 'unknown'}`);

        this.sendDataWebhook(Events.MESSAGES_UPSERT, { ...messageRaw, ...identity });

        await chatbotController.emit({
          instance: { instanceName: this.instance.name, instanceId: this.instanceId },
          remoteJid: messageRaw.key.remoteJid,
          msg: messageRaw,
          pushName: messageRaw.pushName,
        });

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          const chatwootSentMessage = await this.chatwootService.eventWhatsapp(
            Events.MESSAGES_UPSERT,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            messageRaw,
          );

          if (chatwootSentMessage?.id) {
            messageRaw.chatwootMessageId = chatwootSentMessage.id;
            messageRaw.chatwootInboxId = chatwootSentMessage.id;
            messageRaw.chatwootConversationId = chatwootSentMessage.id;
          }
        }

        if (!this.isMediaMessage(message) && message.type !== 'sticker') {
          await this.prismaRepository.message.create({
            data: messageRaw,
          });
        }

        const contact = await this.prismaRepository.contact.findFirst({
          where: { instanceId: this.instanceId, remoteJid: key.remoteJid },
        });

        const contactRaw: any = {
          remoteJid: incomingContact?.profile?.phone,
          pushName,
          // profilePicUrl: '',
          instanceId: this.instanceId,
        };

        if (contactRaw.remoteJid === 'status@broadcast') {
          return;
        }

        if (contact) {
          const contactRaw: any = {
            remoteJid: incomingContact?.profile?.phone,
            pushName,
            // profilePicUrl: '',
            instanceId: this.instanceId,
          };

          this.sendDataWebhook(Events.CONTACTS_UPDATE, contactRaw);

          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
            await this.chatwootService.eventWhatsapp(
              Events.CONTACTS_UPDATE,
              { instanceName: this.instance.name, instanceId: this.instanceId },
              contactRaw,
            );
          }

          await this.prismaRepository.contact.updateMany({
            where: { instanceId: this.instanceId, remoteJid: contact.remoteJid },
            data: contactRaw,
          });
          return;
        }

        this.sendDataWebhook(Events.CONTACTS_UPSERT, contactRaw);

        this.prismaRepository.contact.create({
          data: contactRaw,
        });
      }
      if (received.statuses) {
        for await (const item of received.statuses) {
          try {
            // Attribute the status only from the status itself (recipient_id, else recipient_user_id). Never
            // from this.phoneNumber: it is shared by concurrent webhooks and belongs to another contact.
            const recipientUserId = item?.recipient_user_id ? String(item.recipient_user_id) : undefined;
            const key = {
              id: item.id,
              remoteJid: item?.recipient_id
                ? createJid(String(item.recipient_id))
                : recipientUserId
                  ? bsuidJid(recipientUserId)
                  : undefined,
              fromMe: this.isCloudApiStatusFromMe(item, received),
            };
            const identity = recipientUserId ? { recipientUserId } : {};
            if (settings?.groups_ignore && key.remoteJid?.includes('@g.us')) {
              continue;
            }
            if (key.remoteJid !== 'status@broadcast' && !key?.remoteJid?.match(/(:\d+)/)) {
              const findMessage = await this.prismaRepository.message.findFirst({
                where: {
                  instanceId: this.instanceId,
                  key: {
                    path: ['id'],
                    equals: key.id,
                  },
                },
              });

              if (!findMessage) {
                // Still notify consumers that match by keyId (wamid), e.g. messages not stored in this instance's DB.
                // No messageId and no DB persistence, since MessageUpdate requires an existing Message.
                if (item.status) {
                  this.sendDataWebhook(Events.MESSAGES_UPDATE, {
                    keyId: key.id,
                    remoteJid: key.remoteJid,
                    fromMe: key.fromMe,
                    participant: key?.remoteJid,
                    status: String(item.status).toUpperCase(),
                    instanceId: this.instanceId,
                    ...(Array.isArray(item.errors) && item.errors.length > 0 ? { errors: item.errors } : {}),
                    ...identity,
                  });
                }
                continue;
              }

              // Without recipient ids, use the chat of the stored message (real data, nothing invented)
              if (!key.remoteJid) {
                key.remoteJid = (findMessage as any)?.key?.remoteJid;
              }

              if (item.message === null && item.status === undefined) {
                this.sendDataWebhook(Events.MESSAGES_DELETE, key);

                const message: any = {
                  messageId: findMessage.id,
                  keyId: key.id,
                  remoteJid: key.remoteJid,
                  fromMe: key.fromMe,
                  participant: key?.remoteJid,
                  status: 'DELETED',
                  instanceId: this.instanceId,
                };

                if (message.remoteJid) {
                  await this.prismaRepository.messageUpdate.create({
                    data: message,
                  });
                }

                if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
                  this.chatwootService.eventWhatsapp(
                    Events.MESSAGES_DELETE,
                    { instanceName: this.instance.name, instanceId: this.instanceId },
                    { key: key },
                  );
                }

                continue;
              }

              const message: any = {
                messageId: findMessage.id,
                keyId: key.id,
                remoteJid: key.remoteJid,
                fromMe: key.fromMe,
                participant: key?.remoteJid,
                status: item.status.toUpperCase(),
                instanceId: this.instanceId,
              };

              const errors = Array.isArray(item.errors) && item.errors.length > 0 ? item.errors : undefined;
              if (errors) {
                this.logger.warn(['Cloud API status with errors', key.id, item.status, JSON.stringify(errors)]);
              }

              this.sendDataWebhook(Events.MESSAGES_UPDATE, { ...message, ...(errors ? { errors } : {}), ...identity });

              // MessageUpdate.remoteJid is required: without any chat to attribute it to, emit only
              if (message.remoteJid) {
                await this.prismaRepository.messageUpdate.create({
                  data: message,
                });
              }

              if (findMessage.webhookUrl) {
                await axios.post(findMessage.webhookUrl, message);
              }
            }
          } catch (error) {
            // A failing status must not prevent the remaining statuses of the same webhook from being processed
            this.logger.error(['Error processing Cloud API status', item?.id, item?.status, error?.message]);
          }
        }
      }
    } catch (error) {
      // One message must never take the rest of the batch down; log type and id only (no phone, no content)
      const failed = received?.messages?.[0];
      this.logger.error(['Error processing Cloud API message', failed?.id, failed?.type, error?.message]);
    }
  }

  private convertMessageToRaw(message: any, content: any) {
    let convertMessage: any;

    if (message?.conversation) {
      if (content?.context?.message_id) {
        convertMessage = {
          ...message,
          contextInfo: { stanzaId: content.context.message_id },
        };
        return convertMessage;
      }
      convertMessage = message;
      return convertMessage;
    }

    if (message?.mediaType === 'image') {
      if (content?.context?.message_id) {
        convertMessage = {
          imageMessage: message,
          contextInfo: { stanzaId: content.context.message_id },
        };
        return convertMessage;
      }
      return {
        imageMessage: message,
      };
    }

    if (message?.mediaType === 'video') {
      if (content?.context?.message_id) {
        convertMessage = {
          videoMessage: message,
          contextInfo: { stanzaId: content.context.message_id },
        };
        return convertMessage;
      }
      return {
        videoMessage: message,
      };
    }

    if (message?.mediaType === 'audio') {
      if (content?.context?.message_id) {
        convertMessage = {
          audioMessage: message,
          contextInfo: { stanzaId: content.context.message_id },
        };
        return convertMessage;
      }
      return {
        audioMessage: message,
      };
    }

    if (message?.mediaType === 'document') {
      if (content?.context?.message_id) {
        convertMessage = {
          documentMessage: message,
          contextInfo: { stanzaId: content.context.message_id },
        };
        return convertMessage;
      }
      return {
        documentMessage: message,
      };
    }

    return message;
  }

  protected async eventHandler(content: any) {
    try {
      // Registro para depuración
      this.logger.log('Contenido recibido en eventHandler:');
      // Call SDPs carry ICE credentials, DTLS fingerprints and IP candidates: never log them
      this.logger.log(
        JSON.stringify(content, (key, value) => (key === 'sdp' && typeof value === 'string' ? '[redacted]' : value), 2),
      );

      const database = this.configService.get<Database>('DATABASE');
      const settings = await this.findSettings();

      const supportedTypes = [
        'text',
        'image',
        'video',
        'audio',
        'document',
        'sticker',
        'location',
        'contacts',
        'interactive',
        'button',
        'reaction',
        // forwarded as unsupportedMessage so the client knows something arrived
        'unsupported',
        'order',
      ];

      // Meta can batch several messages in one change: process each one (2.3.7 only read messages[0]),
      // with the contact that matches its sender so pushName is not taken from another contact.
      if (content.messages && content.messages.length > 0) {
        for (const message of content.messages) {
          this.logger.log(`Tipo de mensaje recibido: ${message.type}`);

          if (!supportedTypes.includes(message.type)) {
            this.logger.warn(`Tipo de mensaje no reconocido: ${message.type}`);
            continue;
          }

          // Match the contact by phone, or by BSUID when Meta omits the phone (never undefined === undefined)
          const contact = content.contacts?.find((item: any) =>
            message.from
              ? item?.wa_id === message.from
              : !!message.from_user_id && item?.user_id === message.from_user_id,
          );

          try {
            await this.messageHandle(
              {
                ...content,
                messages: [message],
                contacts: contact ? [contact] : [],
                statuses: undefined,
              },
              database,
              settings,
            );
          } catch (error) {
            this.logger.error(['Error processing Cloud API message', message?.id, message?.type, error?.message]);
          }
        }
      }

      if (content.statuses) {
        await this.messageHandle({ ...content, messages: undefined }, database, settings);
      }

      // Cloud API Calling webhooks (field "calls"): relayed as CALL events for the client to answer
      if (Array.isArray(content.calls) && content.calls.length > 0) {
        this.cloudCallsHandle(content);
      }

      if (!content.messages?.length && !content.statuses && !content.calls?.length) {
        this.logger.warn('No se encontraron mensajes ni estados en el contenido recibido');
      }
    } catch (error) {
      this.logger.error('Error en eventHandler:');
      this.logger.error(error);
    }
  }

  protected async sendMessageWithTyping(number: string, message: any, options?: Options, isIntegration = false) {
    try {
      let quoted: any;
      let webhookUrl: any;
      if (options?.quoted) {
        const m = options?.quoted;

        const msg = m?.key;

        if (!msg) {
          throw 'Message not found';
        }

        quoted = msg;
      }
      if (options?.webhookUrl) {
        webhookUrl = options.webhookUrl;
      }

      let content: any;
      const destination = this.metaDestination(number);
      const messageSent = await (async () => {
        if (message['reactionMessage']) {
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            type: 'reaction',
            ...destination,
            reaction: {
              message_id: message['reactionMessage']['key']['id'],
              emoji: message['reactionMessage']['text'],
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          return await this.post(content, 'messages');
        }
        if (message['locationMessage']) {
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            type: 'location',
            ...destination,
            location: {
              longitude: message['locationMessage']['degreesLongitude'],
              latitude: message['locationMessage']['degreesLatitude'],
              name: message['locationMessage']['name'],
              address: message['locationMessage']['address'],
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          return await this.post(content, 'messages');
        }
        if (message['contacts']) {
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            type: 'contacts',
            ...destination,
            contacts: message['contacts'],
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          message = message['message'];
          return await this.post(content, 'messages');
        }
        if (message['conversation']) {
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            type: 'text',
            ...destination,
            text: {
              body: message['conversation'],
              preview_url: Boolean(options?.linkPreview),
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          return await this.post(content, 'messages');
        }
        if (message['media']) {
          const isImage = typeof message['mimetype'] === 'string' && message['mimetype'].startsWith('image/');

          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            type: message['mediaType'],
            ...destination,
            [message['mediaType']]: {
              [message['type']]: message['id'],
              ...(message['mediaType'] !== 'audio' &&
                message['mediaType'] !== 'video' &&
                message['fileName'] &&
                !isImage && { filename: message['fileName'] }),
              ...(message['mediaType'] !== 'audio' && message['caption'] && { caption: message['caption'] }),
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          return await this.post(content, 'messages');
        }
        if (message['audio']) {
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            type: 'audio',
            ...destination,
            audio: {
              [message['type']]: message['id'],
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          return await this.post(content, 'messages');
        }
        if (message['buttons']) {
          const ctaUrlButton = message['buttons'].find((button) => button.type === 'cta_url');
          if (ctaUrlButton) {
            // WhatsApp Cloud API CTA URL button: a single tappable link button in a
            // free-form (session) message. It cannot be combined with reply buttons.
            content = {
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              ...destination,
              type: 'interactive',
              interactive: {
                type: 'cta_url',
                body: {
                  text: message['text'] || 'Select',
                },
                action: {
                  name: 'cta_url',
                  parameters: {
                    display_text: ctaUrlButton.displayText ?? ctaUrlButton.url,
                    url: ctaUrlButton.url,
                  },
                },
              },
            };
            if (quoted) {
              content.context = { message_id: quoted.id };
            }
            message = {
              conversation: `${message['text'] || 'Select'}\n▶️ ${ctaUrlButton.displayText ?? ctaUrlButton.url}: ${ctaUrlButton.url}\n`,
            };
            return await this.post(content, 'messages');
          }
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            ...destination,
            type: 'interactive',
            interactive: {
              type: 'button',
              body: {
                text: message['text'] || 'Select',
              },
              action: {
                buttons: message['buttons'],
              },
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          let formattedText = '';
          for (const item of message['buttons']) {
            formattedText += `▶️ ${item.reply?.title ?? item.displayText}\n`;
          }
          message = { conversation: `${message['text'] || 'Select'}\n` + formattedText };
          return await this.post(content, 'messages');
        }
        if (message['listMessage']) {
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            ...destination,
            type: 'interactive',
            interactive: {
              type: 'list',
              header: {
                type: 'text',
                text: message['listMessage']['title'],
              },
              body: {
                text: message['listMessage']['description'],
              },
              footer: {
                text: message['listMessage']['footerText'],
              },
              action: {
                button: message['listMessage']['buttonText'],
                sections: message['listMessage']['sections'],
              },
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          let formattedText = '';
          for (const section of message['listMessage']['sections']) {
            formattedText += `${section?.title}\n`;
            for (const row of section.rows) {
              formattedText += `${row?.title}\n`;
            }
          }
          message = { conversation: `${message['listMessage']['title']}\n` + formattedText };
          return await this.post(content, 'messages');
        }
        if (message['template']) {
          content = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            ...destination,
            type: 'template',
            template: {
              name: message['template']['name'],
              language: {
                code: message['template']['language'] || 'en_US',
              },
              components: message['template']['components'],
            },
          };
          quoted ? (content.context = { message_id: quoted.id }) : content;
          message = { conversation: `▶️${message['template']['name']}◀️` };
          return await this.post(content, 'messages');
        }
      })();

      if (messageSent?.error_data || messageSent.message) {
        this.logger.error(messageSent);
        return messageSent;
      }

      const messageRaw: any = {
        key: { fromMe: true, id: messageSent?.messages[0]?.id, remoteJid: this.outboundRemoteJid(number) },
        message: this.convertMessageToRaw(message, content),
        messageType: this.renderMessageType(content.type),
        messageTimestamp: (messageSent?.messages[0]?.timestamp as number) || Math.round(new Date().getTime() / 1000),
        instanceId: this.instanceId,
        webhookUrl,
        status: status[1],
        source: 'unknown',
      };

      this.logger.log(messageRaw);

      this.sendDataWebhook(Events.SEND_MESSAGE, messageRaw);

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled && !isIntegration) {
        this.chatwootService.eventWhatsapp(
          Events.SEND_MESSAGE,
          { instanceName: this.instance.name, instanceId: this.instanceId },
          messageRaw,
        );
      }

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled && isIntegration)
        await chatbotController.emit({
          instance: { instanceName: this.instance.name, instanceId: this.instanceId },
          remoteJid: messageRaw.key.remoteJid,
          msg: messageRaw,
          pushName: messageRaw.pushName,
        });

      await this.prismaRepository.message.create({
        data: messageRaw,
      });

      return messageRaw;
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  // Send Message Controller
  public async textMessage(data: SendTextDto, isIntegration = false) {
    const res = await this.sendMessageWithTyping(
      data.number,
      {
        conversation: data.text,
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      isIntegration,
    );
    return res;
  }

  private async getIdMedia(mediaMessage: any, isFile = false) {
    try {
      const formData = new FormData();

      if (isFile === false) {
        if (isURL(mediaMessage.media)) {
          const response = await axios.get(mediaMessage.media, { responseType: 'arraybuffer' });
          const buffer = Buffer.from(response.data, 'base64');
          formData.append('file', buffer, {
            filename: mediaMessage.fileName || 'media',
            contentType: mediaMessage.mimetype,
          });
        } else {
          const buffer = Buffer.from(mediaMessage.media, 'base64');
          formData.append('file', buffer, {
            filename: mediaMessage.fileName || 'media',
            contentType: mediaMessage.mimetype,
          });
        }
      } else {
        formData.append('file', mediaMessage.media.buffer, {
          filename: mediaMessage.media.originalname,
          contentType: mediaMessage.media.mimetype,
        });
      }

      const mimetype = mediaMessage.mimetype || mediaMessage.media.mimetype;

      formData.append('typeFile', mimetype);
      formData.append('messaging_product', 'whatsapp');

      const token = this.token;

      const headers = { Authorization: `Bearer ${token}` };
      const url = `${this.configService.get<WaBusiness>('WA_BUSINESS').URL}/${
        this.configService.get<WaBusiness>('WA_BUSINESS').VERSION
      }/${this.number}/media`;

      const res = await axios.post(url, formData, { headers });
      return res.data.id;
    } catch (error) {
      this.logger.error(error.response.data);
      throw new InternalServerErrorException(error?.toString() || error);
    }
  }

  private getUrlPathname(url: string) {
    try {
      return new URL(url).pathname;
    } catch {
      return url;
    }
  }

  protected async prepareMediaMessage(mediaMessage: MediaMessage) {
    try {
      // Presigned URLs (e.g. S3 `?X-Amz-...`) break extension-based detection; use only the URL pathname
      const mediaPath = isURL(mediaMessage.media) ? this.getUrlPathname(mediaMessage.media) : mediaMessage.media;

      if (mediaMessage.mediatype === 'document' && !mediaMessage.fileName) {
        const regex = new RegExp(/.*\/(.+?)\./);
        const arrayMatch = regex.exec(mediaPath);
        mediaMessage.fileName = arrayMatch?.[1] ?? 'document';
      }

      if (mediaMessage.mediatype === 'image' && !mediaMessage.fileName) {
        mediaMessage.fileName = 'image.png';
      }

      if (mediaMessage.mediatype === 'video' && !mediaMessage.fileName) {
        mediaMessage.fileName = 'video.mp4';
      }

      let mimetype: string | false;

      const prepareMedia: any = {
        caption: mediaMessage?.caption,
        fileName: mediaMessage.fileName,
        mediaType: mediaMessage.mediatype,
        media: mediaMessage.media,
        gifPlayback: false,
      };

      if (isURL(mediaMessage.media)) {
        mimetype =
          mediaMessage.mimetype ||
          mimeTypes.lookup(mediaPath) ||
          mimeTypes.lookup(mediaMessage.fileName || '') ||
          'application/octet-stream';
        prepareMedia.id = mediaMessage.media;
        prepareMedia.type = 'link';
      } else {
        mimetype = mimeTypes.lookup(mediaMessage.fileName);
        const id = await this.getIdMedia(prepareMedia);
        prepareMedia.id = id;
        prepareMedia.type = 'id';
      }

      prepareMedia.mimetype = mimetype;

      return prepareMedia;
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException(error?.toString() || error);
    }
  }

  public async mediaMessage(data: SendMediaDto, file?: any, isIntegration = false) {
    const mediaData: SendMediaDto = { ...data };

    if (file) mediaData.media = file.buffer.toString('base64');

    const message = await this.prepareMediaMessage(mediaData);

    const mediaSent = await this.sendMessageWithTyping(
      data.number,
      { ...message },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      isIntegration,
    );

    return mediaSent;
  }

  public async processAudio(audio: string, number: string, file: any) {
    number = number.replace(/\D/g, '');
    const hash = `${number}-${new Date().getTime()}`;

    const audioConverterConfig = this.configService.get<AudioConverter>('AUDIO_CONVERTER');
    if (audioConverterConfig.API_URL) {
      this.logger.verbose('Using audio converter API');
      const formData = new FormData();

      if (file) {
        formData.append('file', file.buffer, {
          filename: file.originalname,
          contentType: file.mimetype,
        });
      } else if (isURL(audio)) {
        formData.append('url', audio);
      } else {
        formData.append('base64', audio);
      }

      formData.append('format', 'mp3');

      const response = await axios.post(audioConverterConfig.API_URL, formData, {
        headers: {
          ...formData.getHeaders(),
          apikey: audioConverterConfig.API_KEY,
        },
      });

      const audioConverter = response?.data?.audio || response?.data?.url;

      if (!audioConverter) {
        throw new InternalServerErrorException('Failed to convert audio');
      }

      const prepareMedia: any = {
        fileName: `${hash}.mp3`,
        mediaType: 'audio',
        media: audioConverter,
        mimetype: 'audio/mpeg',
      };

      const id = await this.getIdMedia(prepareMedia);
      prepareMedia.id = id;
      prepareMedia.type = 'id';

      this.logger.verbose('Audio converted');
      return prepareMedia;
    } else {
      let mimetype: string | false;

      const prepareMedia: any = {
        fileName: `${hash}.mp3`,
        mediaType: 'audio',
        media: audio,
      };

      if (isURL(audio)) {
        mimetype = mimeTypes.lookup(audio);
        prepareMedia.id = audio;
        prepareMedia.type = 'link';
      } else if (audio && !file) {
        mimetype = mimeTypes.lookup(prepareMedia.fileName);
        const id = await this.getIdMedia(prepareMedia);
        prepareMedia.id = id;
        prepareMedia.type = 'id';
      } else if (file) {
        prepareMedia.media = file;
        const id = await this.getIdMedia(prepareMedia, true);
        prepareMedia.id = id;
        prepareMedia.type = 'id';
        mimetype = file.mimetype;
      }

      prepareMedia.mimetype = mimetype;

      return prepareMedia;
    }
  }

  public async audioWhatsapp(data: SendAudioDto, file?: any, isIntegration = false) {
    const message = await this.processAudio(data.audio, data.number, file);

    const audioSent = await this.sendMessageWithTyping(
      data.number,
      { ...message },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      isIntegration,
    );

    return audioSent;
  }

  public async buttonMessage(data: SendButtonsDto) {
    const embeddedMedia: any = {};

    const btnItems = {
      text: data.buttons.map((btn) => btn.displayText),
      ids: data.buttons.map((btn) => btn.id),
    };

    if (!arrayUnique(btnItems.text) || !arrayUnique(btnItems.ids)) {
      throw new BadRequestException('Button texts cannot be repeated', 'Button IDs cannot be repeated.');
    }

    // Cloud API CTA URL: exactly one url button, no mixing with reply buttons (they would be silently
    // dropped), and Meta limits display_text to 20 characters.
    const urlButtons = data.buttons.filter((button) => button.type === 'url' && button.url);
    if (urlButtons.length > 0) {
      if (data.buttons.length > 1) {
        throw new BadRequestException('A url (CTA) button must be sent alone on WhatsApp Cloud API');
      }
      if ((urlButtons[0].displayText ?? '').length > 20) {
        throw new BadRequestException('url (CTA) button displayText must be at most 20 characters');
      }
    }

    return await this.sendMessageWithTyping(
      data.number,
      {
        text: !embeddedMedia?.mediaKey ? data.title : undefined,
        buttons: data.buttons.map((button) => {
          if (button.type === 'url' && button.url) {
            return {
              type: 'cta_url',
              displayText: button.displayText,
              url: button.url,
            };
          }
          return {
            type: 'reply',
            reply: {
              title: button.displayText,
              id: button.id,
            },
          };
        }),
        [embeddedMedia?.mediaKey]: embeddedMedia?.message,
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );
  }

  public async locationMessage(data: SendLocationDto) {
    return await this.sendMessageWithTyping(
      data.number,
      {
        locationMessage: {
          degreesLatitude: data.latitude,
          degreesLongitude: data.longitude,
          name: data?.name,
          address: data?.address,
        },
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );
  }

  public async listMessage(data: SendListDto) {
    const sectionsItems = {
      title: data.sections.map((list) => list.title),
    };

    if (!arrayUnique(sectionsItems.title)) {
      throw new BadRequestException('Section tiles cannot be repeated');
    }

    const sendData: any = {
      listMessage: {
        title: data.title,
        description: data.description,
        footerText: data?.footerText,
        buttonText: data?.buttonText,
        sections: data.sections.map((section) => {
          return {
            title: section.title,
            rows: section.rows.map((row) => {
              return {
                title: row.title,
                description: row.description.substring(0, 72),
                id: row.rowId,
              };
            }),
          };
        }),
      },
    };

    return await this.sendMessageWithTyping(data.number, sendData, {
      delay: data?.delay,
      presence: 'composing',
      quoted: data?.quoted,
      linkPreview: data?.linkPreview,
      mentionsEveryOne: data?.mentionsEveryOne,
      mentioned: data?.mentioned,
    });
  }

  public async templateMessage(data: SendTemplateDto, isIntegration = false) {
    const res = await this.sendMessageWithTyping(
      data.number,
      {
        template: {
          name: data.name,
          language: data.language,
          components: data.components,
        },
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
        webhookUrl: data?.webhookUrl,
      },
      isIntegration,
    );
    return res;
  }

  public async contactMessage(data: SendContactDto) {
    const message: any = {};

    const vcard = (contact: ContactMessage) => {
      let result = 'BEGIN:VCARD\n' + 'VERSION:3.0\n' + `N:${contact.fullName}\n` + `FN:${contact.fullName}\n`;

      if (contact.organization) {
        result += `ORG:${contact.organization};\n`;
      }

      if (contact.email) {
        result += `EMAIL:${contact.email}\n`;
      }

      if (contact.url) {
        result += `URL:${contact.url}\n`;
      }

      if (!contact.wuid) {
        contact.wuid = createJid(contact.phoneNumber);
      }

      result += `item1.TEL;waid=${contact.wuid}:${contact.phoneNumber}\n` + 'item1.X-ABLabel:Celular\n' + 'END:VCARD';

      return result;
    };

    if (data.contact.length === 1) {
      message.contact = {
        displayName: data.contact[0].fullName,
        vcard: vcard(data.contact[0]),
      };
    } else {
      message.contactsArrayMessage = {
        displayName: `${data.contact.length} contacts`,
        contacts: data.contact.map((contact) => {
          return {
            displayName: contact.fullName,
            vcard: vcard(contact),
          };
        }),
      };
    }
    return await this.sendMessageWithTyping(
      data.number,
      {
        contacts: data.contact.map((contact) => {
          return {
            name: { formatted_name: contact.fullName, first_name: contact.fullName },
            phones: [{ phone: contact.phoneNumber }],
            urls: [{ url: contact.url }],
            emails: [{ email: contact.email }],
            org: { company: contact.organization },
          };
        }),
        message,
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );
  }

  public async reactionMessage(data: SendReactionDto) {
    return await this.sendMessageWithTyping(data.key.remoteJid, {
      reactionMessage: {
        key: data.key,
        text: data.reaction,
      },
    });
  }

  public async getBase64FromMediaMessage(data: any) {
    try {
      const msg = data.message;
      const messageType = msg.messageType.includes('Message') ? msg.messageType : msg.messageType + 'Message';
      const mediaMessage = msg.message[messageType];

      if (!msg.message?.base64) {
        const buffer = await this.downloadMediaMessage({ type: messageType, ...msg.message });
        msg.message.base64 = buffer.toString('base64');
      }

      return {
        mediaType: msg.messageType,
        fileName: mediaMessage?.fileName || mediaMessage?.filename,
        caption: mediaMessage?.caption,
        size: {
          fileLength: mediaMessage?.fileLength,
          height: mediaMessage?.fileLength,
          width: mediaMessage?.width,
        },
        mimetype: mediaMessage?.mime_type,
        base64: msg.message.base64,
      };
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  public async deleteMessage() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }

  // methods not available on WhatsApp Business API
  public async mediaSticker() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async pollMessage() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async statusMessage() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async reloadConnection() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async whatsappNumber() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  // ---------------------------------------------------------------------------------------------
  // WhatsApp Cloud API Calling (user-initiated calls). Evolution only relays signaling: Meta sends
  // the caller's SDP offer in the "calls" webhook, the client (agent's browser) builds the WebRTC
  // SDP answer and sends it back through preAccept/accept; media flows peer to peer.
  // ---------------------------------------------------------------------------------------------

  // Normalizes each entry of value.calls into a CALL event
  private cloudCallsHandle(content: any) {
    for (const call of content.calls) {
      try {
        if (!call?.id) continue;

        // Only the caller's own contact entry: never take the name of another contact of the batch
        const contact = content.contacts?.find((item: any) => item?.wa_id && item.wa_id === call.from);

        const payload: Record<string, unknown> = {
          provider: 'cloud_api',
          callId: call.id,
          event: call.event,
          direction: call.direction ?? 'USER_INITIATED',
          from: call.from,
          fromJid: call.from ? createJid(call.from) : undefined,
          fromUserId: call.from_user_id,
          to: call.to,
          pushName: contact?.profile?.name,
          timestamp: call.timestamp ? Number(call.timestamp) : undefined,
          instanceId: this.instanceId,
        };

        if (call.session) {
          payload.sdpType = call.session.sdp_type;
          payload.sdp = call.session.sdp;
        }

        if (call.event === 'terminate') {
          Object.assign(payload, {
            status: call.status,
            startTime: call.start_time ? Number(call.start_time) : undefined,
            endTime: call.end_time ? Number(call.end_time) : undefined,
            duration: call.duration !== undefined ? Number(call.duration) : undefined,
            bizOpaqueCallbackData: call.biz_opaque_callback_data,
            errors: Array.isArray(call.errors) && call.errors.length > 0 ? call.errors : undefined,
          });
        }

        this.logger.log(`Cloud API call ${call.event ?? 'event'}: ${call.id}`);
        this.sendDataWebhook(Events.CALL, payload);
      } catch (error) {
        this.logger.error(['Error processing Cloud API call webhook', call?.id, error?.message]);
      }
    }
  }

  // Graph API request for calling endpoints: bounded (the caller hangs up after ~30-60s without an
  // answer) and with errors that tell Meta-side failures apart from bad input.
  private static readonly CALLING_TIMEOUT_MS = 15_000;

  private async callingGraphRequest(method: 'GET' | 'POST', path: string, body?: unknown) {
    const { URL, VERSION } = this.configService.get<WaBusiness>('WA_BUSINESS');
    try {
      const { data } = await axios.request({
        method,
        url: `${URL}/${VERSION}/${this.number}/${path}`,
        data: body,
        timeout: BusinessStartupService.CALLING_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      });
      return data;
    } catch (error) {
      const status: number | undefined = error?.response?.status;
      const metaError = error?.response?.data?.error;
      const detail = metaError?.message || metaError?.error_user_msg || error?.message || 'unknown error';

      if (!error?.response) {
        // Timeout / network: not the client's fault
        throw new InternalServerErrorException(`Meta Graph API unreachable (${path}): ${detail}`);
      }
      if (status >= 500) {
        throw new InternalServerErrorException(`Meta Graph API error ${status} (${path}): ${detail}`);
      }
      // 4xx from Meta: invalid call_id/SDP, expired or unauthorized token, calling disabled...
      const code = metaError?.code ? `, code ${metaError.code}` : '';
      throw new BadRequestException(`Meta rejected ${path} (HTTP ${status}${code}): ${detail}`);
    }
  }

  public async cloudCallAction(action: CloudCallAction, data: CloudCallActionDto) {
    if (!this.token || !this.number) {
      throw new BadRequestException('Instance token (Meta Access Token) or number (Phone Number ID) not configured');
    }

    const content: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      call_id: data.callId,
      action,
    };

    if (action === 'pre_accept' || action === 'accept') {
      if (!data.sdp) {
        throw new BadRequestException('sdp (WebRTC SDP answer) is required for preAccept/accept');
      }
      content.session = { sdp_type: 'answer', sdp: data.sdp };
    }

    if (action === 'accept' && data.bizOpaqueCallbackData) {
      content.biz_opaque_callback_data = data.bizOpaqueCallbackData;
    }

    try {
      const result: any = await this.callingGraphRequest('POST', 'calls', content);
      if (result?.success !== true) {
        throw new BadRequestException(`Meta did not confirm ${action}: ${JSON.stringify(result ?? null)}`);
      }
    } catch (error) {
      this.logger.error(
        `Cloud API call ${action} failed for ${data.callId}: ${JSON.stringify(error?.message ?? error)}`,
      );
      throw error;
    }

    return { success: true, callId: data.callId, action };
  }

  public async getCloudCallSettings() {
    if (!this.token || !this.number) {
      throw new BadRequestException('Instance token (Meta Access Token) or number (Phone Number ID) not configured');
    }

    const data: any = await this.callingGraphRequest('GET', 'settings');
    return { calling: data?.calling ?? null, restrictions: data?.calling?.restrictions ?? data?.restrictions };
  }

  public async setCloudCallSettings(data: CloudCallSettingsDto) {
    if (!this.token || !this.number) {
      throw new BadRequestException('Instance token (Meta Access Token) or number (Phone Number ID) not configured');
    }

    const result: any = await this.callingGraphRequest('POST', 'settings', { calling: data.calling });

    if (result?.success !== true) {
      throw new BadRequestException(`Meta did not confirm the call settings update: ${JSON.stringify(result ?? null)}`);
    }

    return { success: true };
  }

  public async markMessageAsRead(data: ReadMessageDto) {
    try {
      if (!data?.readMessages || data.readMessages.length === 0) {
        throw new BadRequestException('readMessages must contain at least one message');
      }

      if (!this.token || !this.number) {
        throw new BadRequestException('Instance token (Meta Access Token) or number (Phone Number ID) not configured');
      }

      for (const read of data.readMessages) {
        const messageId = read?.id;

        if (!messageId) {
          throw new BadRequestException('Each readMessages entry must contain an id (wamid)');
        }

        const content = {
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
          // optional: also show "typing…" to the user (Meta clears it on reply or after ~25 s)
          ...(data.typingIndicator === true ? { typing_indicator: { type: 'text' } } : {}),
        };

        const result = await this.post(content, 'messages');

        // Meta returns { success: true } for status updates, while post() resolves
        // with the Graph API error payload on failure — treat any error/message
        // shaped response as a failure.
        const isError =
          !result ||
          (result as any)?.error ||
          (result as any)?.error_data ||
          ((result as any)?.success !== true &&
            !(result as any)?.messages &&
            typeof (result as any)?.message === 'string');

        if (isError) {
          const metaMessage =
            (result as any)?.error?.message ||
            (result as any)?.message ||
            JSON.stringify(result ?? 'Unknown Meta API error');
          this.logger.error(`Meta markMessageAsRead failed for ${messageId}: ${metaMessage}`);
          throw new BadRequestException(`Failed to mark message as read: ${metaMessage}`);
        }
      }

      return { message: 'Messages marked as read', read: 'success' };
    } catch (error) {
      if (error?.status) {
        throw error;
      }

      this.logger.error(`Error marking message as read: ${error?.toString()}`);
      throw new BadRequestException('Failed to mark message as read', error?.toString());
    }
  }
  public async archiveChat() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async markChatUnread() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async fetchProfile() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async offerCall() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async sendPresence() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async setPresence() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async fetchPrivacySettings() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updatePrivacySettings() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async fetchBusinessProfile() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateProfileName() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateProfileStatus() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateProfilePicture() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async removeProfilePicture() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async blockUser() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateMessage() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async createGroup() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateGroupPicture() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateGroupSubject() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateGroupDescription() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async findGroup() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async fetchAllGroups() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async inviteCode() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async inviteInfo() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async sendInvite() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async acceptInviteCode() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async revokeInviteCode() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async findParticipants() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateGParticipant() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async updateGSetting() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async toggleEphemeral() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async leaveGroup() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async fetchLabels() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async handleLabel() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async receiveMobileCode() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
  public async fakeCall() {
    throw new BadRequestException('Method not available on WhatsApp Business API');
  }
}
