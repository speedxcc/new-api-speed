"""Additional review required for the historical failed promotion only."""
# PR #5 failed before promotion. Review the cumulative diff from the last
# deployed tree without changing the actual Git parent in the manifest.
PR5_MERGE = 'e2ad09dac8ea805d7e3dea6b4cbf41f434d4bd55'
PR4_MERGE = '778ef1e9b77a0db1c82bdce360d979f983fee806'

# Exact regular-file transitions only. FrontendAddress adds a default and
# validation to the existing options map. A different edit needs a fresh review.
REVIEWED_OPTIONS = {
    ('5673de20698697ce9b930eefd7bfa514fd515bb8', 'bd323803e4a64b43742dec866f3d85f8804f8811'),
}


CUMULATIVE_BASES = {PR5_MERGE: PR4_MERGE}


def reviewed_option(base, entries):
    return base == PR4_MERGE and any(
        entries == [f'100644 blob {blob}\tmodel/option.go' for blob in transition]
        for transition in REVIEWED_OPTIONS)
