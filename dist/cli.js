import fs from 'node:fs';
import { callTool, tools } from './mcp/tools.js';
const [name, ...args] = process.argv.slice(2);
try {
    if (!name || name === '--help')
        console.log('Usage: frontbuild <tool> <JSON | @file | ->\n' +
            tools.map((t) => t.name + '  ' + t.description).join('\n'));
    else if (name === '--list')
        console.log(JSON.stringify(tools, null, 2));
    else {
        const data = args.length ? args.join(' ') : '-';
        const json = data === '-'
            ? fs.readFileSync(0, 'utf8')
            : data.startsWith('@')
                ? fs.readFileSync(data.slice(1), 'utf8')
                : data;
        const ctl = new AbortController();
        process.once('SIGINT', () => ctl.abort());
        process.once('SIGTERM', () => ctl.abort());
        const result = await callTool(name, JSON.parse(json.replace(/^\uFEFF/, '')), ctl.signal);
        console.log(JSON.stringify(result, null, 2));
        if (result && typeof result === 'object' && 'error' in result)
            process.exitCode = 1;
    }
}
catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
}
