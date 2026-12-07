/** Shared rules for questions and conversational forms. No channel or database dependencies. */
export const FIELD_TYPES = ['text', 'email', 'phone', 'number', 'date', 'select', 'media', 'location'];
export const SAFE_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
export const safeName = (name) =>
  SAFE_NAME.test(name ?? '') &&
  !['constructor', 'prototype', '__proto__', 'contact', 'trigger', 'lastMessage', 'apiStatus'].includes(name);

export function validLocation(value) {
  return (
    value &&
    value.latitude !== '' &&
    value.longitude !== '' &&
    value.latitude != null &&
    value.longitude != null &&
    Number.isFinite(Number(value.latitude)) &&
    Math.abs(Number(value.latitude)) <= 90 &&
    Number.isFinite(Number(value.longitude)) &&
    Math.abs(Number(value.longitude)) <= 180
  );
}

export function httpUrl(value) {
  try {
    const url = new URL(String(value ?? '').replace(/\{\{[^}]+\}\}/g, 'sample'));
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function validateInput(type, message, settings = {}) {
  const value = String(message.text ?? '').trim();
  if (type === 'location') return validLocation(message.location);
  if (type === 'media')
    return Boolean(
      message.media &&
      ['image', 'video', 'audio', 'document'].includes(message.media.kind) &&
      (!settings.mediaTypes?.length || settings.mediaTypes.includes(message.media.kind)),
    );
  if (!value || value.length > 4096) return false;
  if (settings.minLength != null && value.length < Number(settings.minLength)) return false;
  if (settings.maxLength != null && value.length > Number(settings.maxLength)) return false;
  switch (type) {
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case 'phone':
      return /^\+?[\d\s()-]{7,20}$/.test(value) && value.replace(/\D/g, '').length >= 7;
    case 'number': {
      const number = Number(value.replace(/,/g, ''));
      return (
        Number.isFinite(number) &&
        (settings.min == null || number >= Number(settings.min)) &&
        (settings.max == null || number <= Number(settings.max))
      );
    }
    case 'date':
      return (
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        !Number.isNaN(Date.parse(value)) &&
        new Date(value).toISOString().slice(0, 10) === value
      );
    default:
      return true;
  }
}

export function formAnswer(field, message) {
  const value = String(message.text ?? '').trim();
  if (value === '/skip' && !field.required) return { valid: true, value: null };
  if (field.type === 'select') {
    const index = (field.options ?? []).findIndex(
      (option, i) => message.replyId === `form_option_${i}` || option.toLowerCase() === value.toLowerCase(),
    );
    return index < 0 ? { valid: false } : { valid: true, value: field.options[index] };
  }
  if (!validateInput(field.type, message, field)) return { valid: false };
  return {
    valid: true,
    value:
      field.type === 'location'
        ? message.location
        : field.type === 'media'
          ? message.media
          : field.type === 'number'
            ? Number(value.replace(/,/g, ''))
            : value,
  };
}

export function checkAdvancedNode(type, data) {
  const errors = [];
  const limit = (key, max) => {
    if (data[key] != null && (typeof data[key] !== 'string' || data[key].length > max))
      errors.push(`${key} must be at most ${max} characters.`);
  };
  for (const [key, max] of Object.entries({
    text: 4096,
    question: type === 'ask_location' ? 1024 : 4096,
    body: 1024,
    header: 60,
    footer: 60,
    caption: 1024,
    buttonText: 20,
    retryMessage: 4096,
    note: 4096,
  }))
    limit(key, max);
  if (data.variable && !safeName(data.variable))
    errors.push('Use a variable name starting with a letter, followed by letters, numbers or underscores.');
  if (
    data.attempts != null &&
    (!Number.isInteger(Number(data.attempts)) || Number(data.attempts) < 1 || Number(data.attempts) > 10)
  )
    errors.push('Attempts must be between 1 and 10.');
  if (data.invalidAction != null && !['drop', 'skip', 'fallback'].includes(data.invalidAction))
    errors.push('Choose an invalid response action.');
  if (
    data.timeoutEnabled &&
    (!Number.isFinite(Number(data.timeoutMinutes)) ||
      Number(data.timeoutMinutes) < 1 ||
      Number(data.timeoutMinutes) > 1440)
  )
    errors.push('Timeout must be between 1 and 1440 minutes.');
  if (data.timeoutEnabled != null && typeof data.timeoutEnabled !== 'boolean')
    errors.push('Timeout enabled must be true or false.');
  for (const key of ['minLength', 'maxLength'])
    if (
      data[key] != null &&
      (!Number.isInteger(Number(data[key])) || Number(data[key]) < 0 || Number(data[key]) > 4096)
    )
      errors.push(`${key} must be between 0 and 4096.`);
  for (const [min, max] of [
    ['minLength', 'maxLength'],
    ['min', 'max'],
  ]) {
    if (data[min] != null && !Number.isFinite(Number(data[min]))) errors.push(`${min} must be a number.`);
    if (data[max] != null && !Number.isFinite(Number(data[max]))) errors.push(`${max} must be a number.`);
    if (data[min] != null && data[max] != null && Number(data[min]) > Number(data[max]))
      errors.push(`${min} cannot exceed ${max}.`);
  }
  if (
    type === 'ask_text' &&
    data.validation &&
    !['none', 'text', 'email', 'phone', 'number', 'date'].includes(data.validation)
  )
    errors.push('Choose a supported answer type.');
  if (
    type === 'ask_media' &&
    data.mediaTypes &&
    (!Array.isArray(data.mediaTypes) ||
      !data.mediaTypes.length ||
      data.mediaTypes.some((kind) => !['image', 'video', 'audio', 'document'].includes(kind)))
  )
    errors.push('Choose at least one supported media type.');
  if (['send_cta_url', 'send_media'].includes(type) && !data.mediaKey && !httpUrl(data.url))
    errors.push('Enter a valid http or https URL.');
  if (type === 'send_location' && !validLocation(data))
    errors.push('Latitude must be -90 to 90 and longitude -180 to 180.');
  if (
    data.headerType &&
    !['none', 'text', ...(type === 'ask_button' ? ['image', 'video', 'document'] : [])].includes(
      data.headerType,
    )
  )
    errors.push('Choose a supported header type.');
  if (['image', 'video', 'document'].includes(data.headerType) && !httpUrl(data.headerUrl))
    errors.push('Add a valid header media URL.');
  for (const key of ['buttons', 'items', 'rules', 'fields', 'responseMappings'])
    if (
      data[key] != null &&
      (!Array.isArray(data[key]) ||
        data[key].some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)))
    )
      errors.push(`${key} must be a list of objects.`);
  for (const key of ['buttons', 'items']) {
    if (!Array.isArray(data[key])) continue;
    const entries = data[key];
    const maxTitle = key === 'buttons' ? 20 : 24;
    if (
      entries.some(
        (entry) => typeof entry?.title !== 'string' || !entry.title.trim() || entry.title.length > maxTitle,
      )
    )
      errors.push(`Every option needs a title of 1–${maxTitle} characters.`);
    if (entries.length < 1 || entries.length > (key === 'buttons' ? 3 : 10))
      errors.push(`Choose 1–${key === 'buttons' ? 3 : 10} options.`);
    if (
      entries.some((entry) => !entry || typeof entry.id !== 'string' || !entry.id || entry.id.length > 60) ||
      new Set(entries.map((entry) => entry?.id)).size !== entries.length
    )
      errors.push('Every option needs a unique id.');
    if (
      entries.some(
        (entry) => String(entry?.description ?? '').length > 72 || String(entry?.section ?? '').length > 24,
      )
    )
      errors.push('Option descriptions allow 72 characters and section titles allow 24.');
  }
  if (type === 'condition' && data.match && !['all', 'any'].includes(data.match))
    errors.push('Choose AND or OR for conditions.');
  if (
    type === 'condition' &&
    Array.isArray(data.rules) &&
    data.rules.some((rule) => String(rule?.value ?? '').length > 1024)
  )
    errors.push('Condition values allow at most 1024 characters.');
  if (type === 'assign_conversation') {
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
    const ids = data.assigneeType === 'team' ? data.memberIds : [data.assigneeId];
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 50 ||
      ids.some((id) => typeof id !== 'string' || !uuid.test(id)) ||
      new Set(ids).size !== ids.length
    )
      errors.push('Choose valid, unique workspace assignees (up to 50).');
  }
  if (type === 'send_form') {
    if (
      typeof data.body !== 'string' ||
      !data.body.trim() ||
      typeof data.buttonText !== 'string' ||
      !data.buttonText.trim()
    )
      errors.push('Add a form introduction and button name.');
    if (!safeName(data.variable)) errors.push('Name the variable that will store the form answers.');
    const fields = Array.isArray(data.fields) ? data.fields : [];
    if (!fields.length || fields.length > 20) errors.push('A form needs between 1 and 20 fields.');
    if (new Set(fields.map((field) => field?.key)).size !== fields.length)
      errors.push('Form field keys must be unique.');
    for (const field of fields) {
      if (
        !field ||
        !safeName(field.key) ||
        typeof field.label !== 'string' ||
        !field.label.trim() ||
        field.label.length > 200 ||
        !FIELD_TYPES.includes(field.type)
      ) {
        errors.push('Each field needs a valid key, label (up to 200 characters) and type.');
        continue;
      }
      if (
        field.type === 'select' &&
        (!Array.isArray(field.options) ||
          !field.options.length ||
          field.options.length > 10 ||
          field.options.some(
            (option) => typeof option !== 'string' || !option.trim() || option.length > 24,
          ) ||
          new Set(field.options.map((option) => String(option).toLowerCase())).size !== field.options.length)
      )
        errors.push(`${field.label}: provide 1–10 unique options, at most 24 characters each.`);
      errors.push(
        ...checkAdvancedNode('field', {
          minLength: field.minLength,
          maxLength: field.maxLength,
          min: field.min,
          max: field.max,
        }).map((error) => `${field.label}: ${error}`),
      );
    }
  }
  return errors;
}
