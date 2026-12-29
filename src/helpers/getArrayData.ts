export function getArrayData<T extends object>(data: Record<string, T> | null | undefined) {
    if (data) {
        return Object.entries(data).map(([key, value]) => ({ ...value, id: key }))
    }
}
