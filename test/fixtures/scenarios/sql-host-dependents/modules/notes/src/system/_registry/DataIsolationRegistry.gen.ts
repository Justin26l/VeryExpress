// Fixture fragment: what the dependent project generates for its own documents.
export type IsolationSource = "user._id" | "user.tenantId";
export type IsolationOnMissing = "skip" | "deny";

export interface DataIsolationEntry {
    field: string;
    source: IsolationSource;
    onMissing: IsolationOnMissing;
}

export const entityIsolation: Record<string, DataIsolationEntry[]> = {
    "NoteEntity": [
        { field: "tenantId", source: "user.tenantId", onMissing: "deny" },
    ]
};
