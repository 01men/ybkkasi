/** ToolResult → Markdown（源项目 markdown() 等价，逐块渲染）。 */
export function toMarkdown(result) {
    const body = result.blocks.map((block) => {
        switch (block.type) {
            case 'metrics':
                return block.items.map((item) => `- ${item.label}：${item.value} ${item.unit ?? ''}`).join('\n');
            case 'text':
                return `## ${block.title}\n\n${block.content}`;
            case 'bars':
                return `## ${block.title}\n\n${block.items.map((item) => `- ${item.label}: ${item.value} ${block.unit ?? ''}`).join('\n')}`;
            case 'table':
                return `## ${block.title}\n\n${[block.columns, block.columns.map(() => '---'), ...block.rows]
                    .map((row) => `| ${row.map((cell) => String(cell).replaceAll('|', '\\|').replaceAll('\n', ' ')).join(' | ')} |`)
                    .join('\n')}`;
            case 'scene':
                return `## ${block.title}\n\n${block.label}：${block.dimensions.join(' × ')} mm；数量 ${block.count}。`;
            default:
                return '';
        }
    }).join('\n\n');
    const warnings = result.warnings.map((warning) => `> ${warning}`).join('\n');
    return `# ${result.title}\n\n${result.createdAt}\n\n${body}\n\n${warnings}\n\n运行编号：${result.runId}\n`;
}
/** 导出文件名（带时间戳片段，便于多次运行区分）。 */
export function exportFileName(result, extension) {
    const stamp = result.createdAt.replace(/[:.]/g, '-').slice(0, 19);
    return `${result.toolId}-${stamp}.${extension}`;
}
