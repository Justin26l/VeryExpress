// Fixture fragment: what the dependent project generates for its own documents.
export type VexFieldType =
    | "onCreateTimestamp"
    | "onCreateUnixTimestamp"
    | "onUpdateTimestamp"
    | "onUpdateUnixTimestamp"
    | "onCreateUserId"
    | "onUpdateUserId";

export interface VexFieldEntry {
    field: string;
    type: VexFieldType;
}

export const entityVexFields: Record<string, VexFieldEntry[]> = {
    "NoteEntity": [
        { field: "createdBy", type: "onCreateUserId" },
    ]
};

export const entitySoftDeleteFields: Record<string, string> = {
    "NoteEntity": "isDeleted"
};
