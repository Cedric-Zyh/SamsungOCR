import {isDanzhengtongSealArtifact} from './seal_component_fields.mjs';
import {mergeSealArtifacts, sealImageUrl} from './seal_workspace.mjs';
import {normalizedPageBox, reviewEvidencePage} from './page_location.mjs';

const objects = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object') : [];
const text = value => typeof value === 'string' ? value.trim() : '';
const image = (...urls) => urls.map(sealImageUrl).find(Boolean) || '';
const isRemoteCheck = check => check?.recognition_mode === 'danzhengtong'
  || [check?.source, check?.backend].some(value => text(value).includes('单证通'));

function uploadedPage(record) {
  const source = record.sample_center && text(record.filename)
    ? `/files/samples/original/${encodeURIComponent(record.filename)}`
    : text(record.stored_name) ? `/files/uploads/${encodeURIComponent(record.stored_name)}` : '';
  return image(record.original_url, source, record.preview_url);
}

function legacySealBox(item, record, variants, savedItems) {
  const remote = isDanzhengtongSealArtifact(item);
  const variant = variants.find(entry => (entry.method === 'danzhengtong') === remote
    && objects(entry.details?.processing_artifacts?.seals).some(artifact =>
      artifact.original_url === item.original_url && artifact.index === item.index));
  if (!variant && variants.length) return null;
  const details = variant?.details || record;
  if (remote && item.req_uuid) {
    const request = objects(details.danzhengtong_seal?.requests).find(request =>
      (request.req_uuid || request.reqUuid) === item.req_uuid);
    const box = normalizedPageBox(request?.region);
    if (box) return box;
  }
  const regions = objects(details.seal_check?.regions);
  const artifacts = variant ? objects(details.processing_artifacts?.seals) : savedItems;
  if (!remote && Number.isInteger(item.index) && item.index >= 0
    && (item.source !== '清瞳印章区域' || regions.length === artifacts.length)) {
    const box = normalizedPageBox(regions[item.index]);
    if (box) return box;
  }
  const pageRegions = objects(record.seal_regions);
  return !variants.length && savedItems.length === 1 && pageRegions.length === 1
    ? normalizedPageBox(pageRegions[0]) : null;
}

/** Project saved provider results into the workspace without changing OCR evidence. */
export function sealWorkspaceArtifacts(record = {}) {
  record ||= {};
  const savedItems = objects(record.processing_artifacts?.seals);
  const variants = objects(record.recognition_variants?.seal);
  const remoteVariants = variants.filter(row => row.method === 'danzhengtong');
  const entries = remoteVariants.length ? remoteVariants : isRemoteCheck(record.seal_check)
    ? [{details: {seal_check: record.seal_check}}] : [];
  const evidencePage = reviewEvidencePage(record), footer = record.page_group?.footer_result_id;
  const locate = item => {
    if (!evidencePage.url || !sealImageUrl(item.original_url)) return item;
    const location = normalizedPageBox(item.page_box) || legacySealBox(item, record, footer ? [] : variants, savedItems);
    return location ? {...item, pageLocation: {location, pageUrl: evidencePage.url, pageLabel: evidencePage.label}} : item;
  };
  const candidates = [
    ...savedItems.map(locate),
    ...entries.flatMap(entry => objects(entry.details?.processing_artifacts?.seals)
      .map(item => ({...item, provider: 'danzhengtong'})).map(item => footer ? item : locate(item))),
  ];
  const items = mergeSealArtifacts(candidates).map(item => {
    const remote = isDanzhengtongSealArtifact(item), original = sealImageUrl(item.original_url);
    const sameCrop = original ? candidates.filter(candidate => candidate.original_url === original
      && isDanzhengtongSealArtifact(candidate) === remote) : [];
    const aligned = candidate => remote ? image(candidate.input_url, candidate.color_isolated_url) : sealImageUrl(candidate.color_isolated_url);
    const alignedUrl = aligned(item);
    return {...item, pageLocation: sameCrop.find(candidate => candidate.pageLocation)?.pageLocation,
      alignedComparison: Boolean(alignedUrl) && sameCrop.some(candidate => aligned(candidate) === alignedUrl)};
  });
  const page = uploadedPage(record);
  const checks = entries.map(entry => entry.details?.seal_check || {});
  if (items.some(isDanzhengtongSealArtifact)) {
    return items.map(item => {
      if (!isDanzhengtongSealArtifact(item)) return item;
      const check = checks.find(check => text(check.recognized || check.display_text) === text(item.provider_text));
      const upload = image(item.input_url, item.color_isolated_url, item.original_url);
      return {...item, ...(check ? {provider_status: check.status} : {}),
        ...(!upload && page ? {input_url: page, input_label: '上传图（整页回单）', fallback_upload: true} : {})};
    });
  }
  for (const entry of entries) {
    const check = entry.details?.seal_check || {};
    const values = Array.isArray(entry.value) ? entry.value.filter(value => typeof value === 'string') : [];
    items.push({provider: 'danzhengtong', index: 0,
      provider_text: entry.error ? '' : text(check.recognized || check.display_text) || values.join('；'),
      provider_status: entry.error ? '识别失败' : check.status,
      provider_color: text(check.provider_color), provider_seal_type: text(check.provider_seal_type),
      input_url: image(entry.details?.input_url, check.input_url) || page,
      input_label: image(entry.details?.input_url, check.input_url) ? '上传图' : '上传图（整页回单）',
      returned_image_status: 'unavailable', fallback_upload: true});
  }
  return items;
}
