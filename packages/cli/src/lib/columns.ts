/** Rows padded to the widest cell in each column, the last one left as it is. */
export function columns(rows: string[][]): string[] {
    const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)));
    return rows.map(row =>
        row
            .map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!)))
            .join('  ')
            .trimEnd(),
    );
}
