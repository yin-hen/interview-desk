import { nativeImage } from 'electron';
import { getConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import { recognizeImage } from './ocr.mjs';
import {
  assertCredentialOrigin,
  endpointOrigin,
  selectVisionKey,
  validateEndpoint,
} from '../shared/network-policy.mjs';

const log = createLogger('vision');

function imagePreview(imagePath) {
  const image = nativeImage.createFromPath(imagePath);
  if (image.isEmpty()) throw new Error('无法读取截图文件');
  const size = image.getSize();
  const preview = image.resize({
    width: Math.min(180, Math.max(1, size.width)),
    quality: 'good',
  });
  return {
    image,
    size,
    previewDataUrl: `data:image/jpeg;base64,${preview.toJPEG(72).toString('base64')}`,
  };
}

function imageDataUrl(image, maxWidth) {
  const size = image.getSize();
  const width = Math.max(320, Number(maxWidth) || 1600);
  const scaled =
    size.width > width
      ? image.resize({ width, quality: 'good' })
      : image;
  return `data:image/jpeg;base64,${scaled.toJPEG(84).toString('base64')}`;
}

export function resolveVisionLlm(config = getConfig()) {
  const { llm, vision } = config;
  const baseUrl = String(vision.baseUrl || llm.baseUrl).trim();
  const apiKey = String(
    selectVisionKey({
      visionBaseUrl: baseUrl,
      llmBaseUrl: llm.baseUrl,
      visionKey: vision.apiKey,
      llmKey: llm.apiKey,
      reuseLlmKey: vision.reuseLlmKey === true,
    }) || '',
  ).trim();
  let apiKeyOrigin =
    vision.apiKey && vision.apiKeyOrigin
      ? vision.apiKeyOrigin
      : vision.reuseLlmKey === true
        ? llm.apiKeyOrigin
        : '';
  if (apiKey && !apiKeyOrigin) {
    try {
      apiKeyOrigin = endpointOrigin(baseUrl);
    } catch {
      apiKeyOrigin = '';
    }
  }
  if (apiKey) {
    assertCredentialOrigin({
      apiKey,
      apiKeyOrigin,
      endpoint: baseUrl,
      label: '视觉服务',
    });
  }
  return {
    baseUrl,
    apiKey,
    apiKeyOrigin,
    reuseLlmKey: vision.reuseLlmKey === true,
    model: String(vision.model || '').trim(),
    temperature: Number(llm.temperature),
  };
}

export async function prepareScreenshotInput(imagePath, { config = getConfig(), forceOcr = false } = {}) {
  const { vision } = config;
  const mode = !forceOcr && vision.mode === 'vision' ? 'vision' : 'ocr';
  const meta = imagePreview(imagePath);
  const needsOcr = mode === 'ocr' || vision.questionGate !== false;
  const base = {
    mode,
    filePath: imagePath,
    previewDataUrl: meta.previewDataUrl,
    width: meta.size.width,
    height: meta.size.height,
  };

  let ocr = null;
  let ocrError = '';
  if (needsOcr) {
    try {
      ocr = await recognizeImage(imagePath, { language: vision.language });
      log.info('ocr finished', {
        mode,
        chars: ocr.text.length,
        lines: ocr.lines.length,
        elapsedMs: ocr.elapsedMs,
      });
    } catch (error) {
      if (mode === 'ocr') throw error;
      ocrError = error.message;
      log.warn('gate OCR failed in vision mode; continuing without preflight text', {
        error: error.message,
      });
    }
  }

  if (mode === 'vision') {
    const resolved = resolveVisionLlm(config);
    if (!resolved.model) {
      throw new Error('已选择视觉模型模式，但设置中的视觉模型为空');
    }
    if (!resolved.baseUrl) {
      throw new Error('视觉模型 Base URL 为空');
    }
    validateEndpoint(resolved.baseUrl, {
      localOnly: config.network?.localOnly === true,
      label: '视觉服务',
    });
    log.info('vision image prepared', {
      width: meta.size.width,
      height: meta.size.height,
      model: resolved.model,
    });
    return {
      ...base,
      imageDataUrl: imageDataUrl(meta.image, vision.maxImageWidth),
      ocrText: ocr?.text || '',
      ocrRawText: ocr?.rawText || '',
      ocrLines: ocr?.lines || [],
      ocrElapsedMs: ocr?.elapsedMs || 0,
      ocrLanguage: ocr?.language || '',
      ocrError,
    };
  }

  if (!ocr.text) {
    throw new Error('截图里没有识别到文字；请换到题干区域或改用视觉模型模式');
  }
  return {
    ...base,
    ocrText: ocr.text,
    ocrRawText: ocr.rawText,
    ocrLines: ocr.lines,
    ocrElapsedMs: ocr.elapsedMs,
    ocrLanguage: ocr.language,
  };
}
