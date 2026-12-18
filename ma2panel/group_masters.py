"""Pure helpers for runtime group masters and structured desk pages."""
import math


def normalize_group_master_value(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("Invalid group master level")
    return max(0, min(100, round(value)))


def build_group_masters_map(groups, group_masters):
    return {str(group['id']): normalize_group_master_value(group_masters.get(str(group['id']), 100))
            for group in groups}


def compute_fixture_group_multipliers(groups, group_masters):
    result = {}
    for group in groups:
        level = normalize_group_master_value(group_masters.get(str(group['id']), 100))
        if level == 100:
            continue
        for fid in group.get('fixtures', group.get('ids', [])):
            fid = int(fid)
            result[fid] = min(result.get(fid, 1.0), level / 100.0)
    return result


def sanitize_desk_pages(raw_pages, max_pages=8):
    if not isinstance(raw_pages, list) or len(raw_pages) > max_pages:
        raise ValueError('Invalid desk pages')
    pages, seen = [], set()
    for row in raw_pages:
        if not isinstance(row, dict) or not isinstance(row.get('id'), str) or not isinstance(row.get('name'), str):
            raise ValueError('Invalid desk page')
        page_id, name = row['id'].strip(), row['name'].strip()
        if not page_id or page_id in seen or not name or len(name) > 32:
            raise ValueError('Invalid desk page')
        seen.add(page_id)
        pages.append({'id': page_id, 'name': name})
    return pages


def prune_scene_pages(scenes, pages):
    valid = {page['id'] for page in pages}
    changed = False
    for scene in scenes:
        if scene.get('page_id') and scene['page_id'] not in valid:
            scene['page_id'] = None
            changed = True
    return changed
