/** Soft remove: `campaigns.archived_at` is set by an admin; NULL means the campaign is tracked. */
export const isArchived = (c: { archived_at?: string | null }) => !!c.archived_at;

/** Splits a registered-campaigns list into tracked and removed. */
export function splitByArchived<T extends { archived_at?: string | null }>(rows: T[]): { tracked: T[]; removed: T[] } {
    return { tracked: rows.filter((r) => !isArchived(r)), removed: rows.filter(isArchived) };
}
