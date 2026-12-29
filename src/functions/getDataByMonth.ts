

export function getDataByMonth<T extends { date: string | number }>(data: T[], month?: number): T[] {
    const currentYear = new Date().getFullYear()

    return data.filter((item) => {
        const itemDate = new Date(item.date); 
        const itemYear =  itemDate.getFullYear()
        const itemMonth = itemDate.getMonth() ; 
        return (itemMonth === month && itemYear===currentYear);
    });
}
