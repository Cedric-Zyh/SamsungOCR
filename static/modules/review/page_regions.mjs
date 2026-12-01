import {normalizedPageBox} from './page_location.mjs';
import {dateWorkspaceModel, requirementWorkspaceModel} from './region_workspace.mjs';
import {sealWorkspaceArtifacts} from './seal_artifacts.mjs';
import {preferredSealIndex, sealWorkspaceLabel, sealWorkspaceModel} from './seal_workspace.mjs';

const area = box => box[2] * box[3];

function sameSeal(a, b) {
  const width = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  if (width <= 0 || height <= 0) return false;
  const overlap = width * height;
  return overlap / (area(a) + area(b) - overlap) >= .85;
}

export function reviewPageRegions(record) {
  const regions = (Array.isArray(record.seal_regions) ? record.seal_regions : []).flatMap((item, index) => {
    const box = normalizedPageBox(item);
    return box ? [{group: 'seal', color: item.color, label: `印章 ${index + 1}`, box}] : [];
  });
  const artifacts = sealWorkspaceArtifacts(record);
  const preferred = artifacts[preferredSealIndex(record, artifacts)];
  for (const item of preferred ? [preferred, ...artifacts.filter(artifact => artifact !== preferred)] : artifacts) {
    const box = item.pageLocation?.location;
    if (!box) continue;
    const sealIndex = artifacts.indexOf(item);
    const label = sealWorkspaceLabel(item, sealIndex);
    const detail = {label, ...sealWorkspaceModel(item)};
    const same = regions.find(region => sameSeal(region.box, box));
    if (!same) regions.push({group: 'seal', color: item.color, label, box, detail, sealIndex});
    else if (!same.detail) Object.assign(same, {label, detail, sealIndex});
  }
  for (const detail of [dateWorkspaceModel(record), requirementWorkspaceModel(record)]) {
    if (detail.location) regions.push({group: detail.group, label: detail.label, box: detail.location, detail});
  }
  // Keep small controls clickable where the receipt's date and stamp overlap.
  return regions.sort((a, b) => area(b.box) - area(a.box));
}
