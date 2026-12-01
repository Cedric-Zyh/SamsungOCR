"""Date annotations used as independently confirmed sample labels."""


def confirmed_sample_date(entry):
    if entry.get('date_annotation_source') == 'danzhengtong':
        return None
    return '' if entry.get('date_present') is False else entry.get('actual_date')
