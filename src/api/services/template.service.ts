import { InstanceDto } from '@api/dto/instance.dto';
import { TemplateDto } from '@api/dto/template.dto';
import { PrismaRepository } from '@api/repository/repository.service';
import { ConfigService, WaBusiness } from '@config/env.config';
import { Logger } from '@config/logger.config';
import axios from 'axios';

import { WAMonitoringService } from './monitor.service';

export class TemplateService {
  constructor(
    private readonly waMonitor: WAMonitoringService,
    public readonly prismaRepository: PrismaRepository,
    private readonly configService: ConfigService,
  ) {}

  private readonly logger = new Logger('TemplateService');

  private businessId: string;
  private token: string;

  public async find(instance: InstanceDto) {
    const getInstance = await this.waMonitor.waInstances[instance.instanceName].instance;

    if (!getInstance) {
      throw new Error('Instance not found');
    }

    this.businessId = getInstance.businessId;
    this.token = getInstance.token;

    return await this.fetchAllTemplates();
  }

  // Meta pages message_templates (25 per page by default). Follow paging.cursors.after until the last page
  // and return the same flat array as before. Any Meta error or a page limit hit fails the whole request:
  // never a partial list or undefined.
  private static readonly TEMPLATE_PAGE_SIZE = 100;
  private static readonly TEMPLATE_MAX_PAGES = 50;

  private async fetchAllTemplates() {
    const templates: any[] = [];
    let after: string | undefined;

    for (let page = 0; page < TemplateService.TEMPLATE_MAX_PAGES; page++) {
      const response = await this.requestTemplatePage(after);

      if (!response || response.error || !Array.isArray(response.data)) {
        const metaError = new Error(response?.error?.message || 'Invalid response from WhatsApp API');
        (metaError as any).template = response?.error ?? { message: 'Invalid response from WhatsApp API' };
        throw metaError;
      }

      templates.push(...response.data);

      const next = response.paging?.cursors?.after;
      if (!response.paging?.next || !next || next === after) {
        return templates;
      }
      after = next;
    }

    const limitError = new Error('Too many template pages');
    (limitError as any).template = {
      message: `More than ${TemplateService.TEMPLATE_MAX_PAGES * TemplateService.TEMPLATE_PAGE_SIZE} templates`,
    };
    throw limitError;
  }

  private async requestTemplatePage(after?: string) {
    const { URL, VERSION } = this.configService.get<WaBusiness>('WA_BUSINESS');
    const urlServer = `${URL}/${VERSION}/${this.businessId}/message_templates`;
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` };
    const params: Record<string, string | number> = { limit: TemplateService.TEMPLATE_PAGE_SIZE };
    if (after) params.after = after;

    try {
      const result = await axios.get(urlServer, { headers, params });
      return result.data;
    } catch (e) {
      this.logger.error(
        'WhatsApp API request error: ' + (e.response?.data ? JSON.stringify(e.response?.data) : e.message),
      );
      if (e.response?.data) {
        return e.response.data;
      }
      throw new Error(`Connection error: ${e.message}`);
    }
  }

  public async create(instance: InstanceDto, data: TemplateDto) {
    try {
      const getInstance = await this.waMonitor.waInstances[instance.instanceName].instance;

      if (!getInstance) {
        throw new Error('Instance not found');
      }

      this.businessId = getInstance.businessId;
      this.token = getInstance.token;

      const postData = {
        name: data.name,
        category: data.category,
        allow_category_change: data.allowCategoryChange,
        language: data.language,
        components: data.components,
      };

      const response = await this.requestTemplate(postData, 'POST');

      if (!response || response.error) {
        // If there's an error from WhatsApp API, throw it with the real error data
        if (response && response.error) {
          // Create an error object that includes the template field for Meta errors
          const metaError = new Error(response.error.message || 'WhatsApp API Error');
          (metaError as any).template = response.error;
          throw metaError;
        }
        throw new Error('Error to create template');
      }

      const template = await this.prismaRepository.template.create({
        data: {
          templateId: response.id,
          name: data.name,
          template: response,
          webhookUrl: data.webhookUrl,
          instanceId: getInstance.id,
        },
      });

      return template;
    } catch (error) {
      this.logger.error('Error in create template: ' + error);
      // Propagate the real error instead of "engolindo" it
      throw error;
    }
  }

  public async edit(
    instance: InstanceDto,
    data: { templateId: string; category?: string; components?: any; allowCategoryChange?: boolean; ttl?: number },
  ) {
    const getInstance = await this.waMonitor.waInstances[instance.instanceName].instance;
    if (!getInstance) {
      throw new Error('Instance not found');
    }

    this.businessId = getInstance.businessId;
    this.token = getInstance.token;

    const payload: Record<string, unknown> = {};
    if (typeof data.category === 'string') payload.category = data.category;
    if (typeof data.allowCategoryChange === 'boolean') payload.allow_category_change = data.allowCategoryChange;
    if (typeof data.ttl === 'number') payload.time_to_live = data.ttl;
    if (data.components) payload.components = data.components;

    const response = await this.requestEditTemplate(data.templateId, payload);

    if (!response || response.error) {
      if (response && response.error) {
        const metaError = new Error(response.error.message || 'WhatsApp API Error');
        (metaError as any).template = response.error;
        throw metaError;
      }
      throw new Error('Error to edit template');
    }

    return response;
  }

  public async delete(instance: InstanceDto, data: { name: string; hsmId?: string }) {
    const getInstance = await this.waMonitor.waInstances[instance.instanceName].instance;
    if (!getInstance) {
      throw new Error('Instance not found');
    }

    this.businessId = getInstance.businessId;
    this.token = getInstance.token;

    const response = await this.requestDeleteTemplate({ name: data.name, hsm_id: data.hsmId });

    if (!response || response.error) {
      if (response && response.error) {
        const metaError = new Error(response.error.message || 'WhatsApp API Error');
        (metaError as any).template = response.error;
        throw metaError;
      }
      throw new Error('Error to delete template');
    }

    try {
      // Best-effort local cleanup of stored template metadata
      await this.prismaRepository.template.deleteMany({
        where: {
          OR: [
            { name: data.name, instanceId: getInstance.id },
            data.hsmId ? { templateId: data.hsmId, instanceId: getInstance.id } : undefined,
          ].filter(Boolean) as any,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to cleanup local template records after delete: ${(err as Error)?.message || String(err)}`,
      );
    }

    return response;
  }

  private async requestTemplate(data: any, method: string) {
    try {
      let urlServer = this.configService.get<WaBusiness>('WA_BUSINESS').URL;
      const version = this.configService.get<WaBusiness>('WA_BUSINESS').VERSION;
      urlServer = `${urlServer}/${version}/${this.businessId}/message_templates`;
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` };

      if (method === 'GET') {
        const result = await axios.get(urlServer, { headers });
        return result.data;
      } else if (method === 'POST') {
        const result = await axios.post(urlServer, data, { headers });
        return result.data;
      }
    } catch (e) {
      this.logger.error(
        'WhatsApp API request error: ' + (e.response?.data ? JSON.stringify(e.response?.data) : e.message),
      );

      // Return the complete error response from WhatsApp API
      if (e.response?.data) {
        return e.response.data;
      }

      // If no response data, throw connection error
      throw new Error(`Connection error: ${e.message}`);
    }
  }

  private async requestEditTemplate(templateId: string, data: any) {
    try {
      let urlServer = this.configService.get<WaBusiness>('WA_BUSINESS').URL;
      const version = this.configService.get<WaBusiness>('WA_BUSINESS').VERSION;
      urlServer = `${urlServer}/${version}/${templateId}`;
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` };
      const result = await axios.post(urlServer, data, { headers });
      return result.data;
    } catch (e) {
      this.logger.error(
        'WhatsApp API request error: ' + (e.response?.data ? JSON.stringify(e.response?.data) : e.message),
      );
      if (e.response?.data) return e.response.data;
      throw new Error(`Connection error: ${e.message}`);
    }
  }

  private async requestDeleteTemplate(params: { name: string; hsm_id?: string }) {
    try {
      let urlServer = this.configService.get<WaBusiness>('WA_BUSINESS').URL;
      const version = this.configService.get<WaBusiness>('WA_BUSINESS').VERSION;
      urlServer = `${urlServer}/${version}/${this.businessId}/message_templates`;
      const headers = { Authorization: `Bearer ${this.token}` };
      const result = await axios.delete(urlServer, { headers, params });
      return result.data;
    } catch (e) {
      this.logger.error(
        'WhatsApp API request error: ' + (e.response?.data ? JSON.stringify(e.response?.data) : e.message),
      );
      if (e.response?.data) return e.response.data;
      throw new Error(`Connection error: ${e.message}`);
    }
  }
}
