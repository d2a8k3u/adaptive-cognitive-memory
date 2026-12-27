"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_HEAD_WORDS = void 0;
exports.keyHit = keyHit;
exports.parseStoredList = parseStoredList;
exports.closestMatch = closestMatch;
exports.commandHead = commandHead;
exports.failedCommandAnchors = failedCommandAnchors;
exports.targetLookup = targetLookup;
const node_path_1 = require("node:path");
const prompt_1 = require("./prompt");
const CONFLICT_KEY_NAMESPACE_SEPARATOR = ".";
exports.MAX_HEAD_WORDS = 3;
const MAX_COMMAND_SEGMENTS = 32;
const DIRECTORY_SEPARATOR = "/";
const EXTENSION_MARK = ".";
const PARENT_DIRECTORY = "..";
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_WRAPPERS = new Set([
    "sudo",
    "env",
    "npx",
    "pnpx",
    "bunx",
    "uvx",
    "time",
    "nohup",
    "exec",
    "command",
]);
const RUNNER_SUBCOMMANDS = new Map([
    ["uv", ["run"]],
    ["poetry", ["run"]],
    ["pipenv", ["run"]],
    ["pdm", ["run"]],
    ["hatch", ["run"]],
    ["pipx", ["run"]],
    ["pnpm", ["exec", "dlx"]],
    ["npm", ["exec"]],
    ["yarn", ["dlx", "exec"]],
    ["bun", ["x"]],
]);
const NAVIGATION_COMMANDS = new Set([
    "cd",
    "pushd",
    "popd",
    "source",
    ".",
    "export",
    "set",
]);
const FLAG_MARK = "-";
const REDIRECTION = /[<>]/;
const OPEN_REDIRECTION = /[<>]$/;
const PIPE = "|";
const AMPERSAND = "&";
const OUTPUT_REDIRECTION = ">";
const NEWLINE = "\n";
const LIST_SEPARATORS = new Set([";", NEWLINE]);
const QUOTES = new Set(["'", '"']);
const LINE_CONTINUATION = `\\${NEWLINE}`;
const HEREDOC_OPENER = /(?<!<)<<(-?)[ \t]*(['"]?)([A-Za-z_][\w.-]*)\2/g;
const LEADING_TABS = /^\t+/;
const COMMENT_MARK = "#";
const COMMENT_LINE = /^\s*#/;
const WORDS_WITHOUT_COMMAND = new Set([
    "done",
    "fi",
    "esac",
    "}",
    ")",
    "for",
    "select",
]);
const WORDS_BEFORE_COMMAND = new Set([
    "do",
    "then",
    "else",
    "elif",
    "if",
    "while",
    "until",
    "!",
    "{",
    "(",
]);
const CASE_START = "case";
const CASE_SUBJECT_END = "in";
const MAX_CASE_SUBJECT_LENGTH = 200;
const QUOTED_TEXT = /"[^"]*"|'[^']*'/.source;
const CASE_HEADER = String.raw `(?<![^\s;&|(])${CASE_START}\s[^\n]{0,${MAX_CASE_SUBJECT_LENGTH}}?\s${CASE_SUBJECT_END}(?=[\s(])`;
const CASE_ARM_END = /;(?:;&?|&)/.source;
const MAX_TRAILING_COMMENT_LENGTH = 200;
const BLANKS_AND_TRAILING_COMMENT = String.raw `\s*(?:#[^\n]{0,${MAX_TRAILING_COMMENT_LENGTH}}\n\s*)?`;
const PATTERN_WORD = String.raw `(?:${QUOTED_TEXT}|[^\s"'()|;&])+`;
const PATTERN_LIST = String.raw `(?:\([ \t]*)?${PATTERN_WORD}(?:[ \t]*\|[ \t]*${PATTERN_WORD})*[ \t]*\)`;
const QUOTED_TEXT_OR_CASE_ARM = new RegExp(`(?<quoted>${QUOTED_TEXT})|(?<lead>(?:${CASE_HEADER}|${CASE_ARM_END})${BLANKS_AND_TRAILING_COMMENT})${PATTERN_LIST}`, "g");
const FUNCTION_START = "function";
const FUNCTION_PARENTHESES = "()";
const WHITESPACE = /\s/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LISTING_COMMANDS = new Set(["ls", "tree", "du"]);
const GO_PACKAGE_WILDCARD = /\/\.\.\.$/;
const TRAILING_SEPARATORS = /\/+$/;
const MAX_NESTING_DEPTH = 3;
const SHELLS = new Set(["bash", "sh", "zsh"]);
const SHELL_OPTION_MARK = /^[-+]/;
const SHELL_SCRIPT_FLAG = /^-[a-z]*c[a-z]*$/;
const SHELL_OPTIONS_WITH_VALUE = new Set(["-o", "+o", "-O", "+O"]);
const EXEC_SUBCOMMAND = "exec";
const COMPOSE_OPTIONS_WITH_VALUE = new Set([
    "-f",
    "--file",
    "-p",
    "--project-name",
    "--project-directory",
    "--env-file",
    "--profile",
    "--ansi",
    "--progress",
    "--parallel",
]);
const CONTAINER_EXEC_OPTIONS_WITH_VALUE = new Set([
    "-e",
    "--env",
    "--env-file",
    "-w",
    "--workdir",
    "-u",
    "--user",
    "--detach-keys",
    "--index",
]);
const PATH_ANCHOR_CLASSES_CLOSEST_FIRST = ["paths", "names", "directories", "extensions"];
const CONTAINER_TOOLS = [
    { words: ["docker", "compose"], optionsWithValue: COMPOSE_OPTIONS_WITH_VALUE },
    { words: ["docker-compose"], optionsWithValue: COMPOSE_OPTIONS_WITH_VALUE },
    { words: ["docker"], optionsWithValue: new Set() },
];
function topicSegments(conflictKey) {
    const segments = conflictKey.split(CONFLICT_KEY_NAMESPACE_SEPARATOR);
    const topic = segments.length > 1 ? segments.slice(1) : segments;
    return (0, prompt_1.wordsOf)(topic.join(" "));
}
function intersects(tokens, words) {
    return words.some((word) => tokens.has(word));
}
function anchorWordsPresent(tokens, anchor) {
    const words = (0, prompt_1.wordsOf)(anchor);
    return words.length > 0 && words.every((word) => tokens.has(word));
}
function keyHit(tokens, keys) {
    return (intersects(tokens, topicSegments(keys.conflictKey)) ||
        intersects(tokens, (0, prompt_1.wordsOf)(keys.keywords)) ||
        keys.anchors.some((anchor) => anchorWordsPresent(tokens, anchor)));
}
function parseStoredList(memoryId, field, stored) {
    if (stored === "") {
        return [];
    }
    const parsed = JSON.parse(stored);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
        throw new Error(`memory ${memoryId} has malformed ${field}`);
    }
    return parsed;
}
function closestMatch(stored, lookup, muted) {
    const rank = lookup.findIndex((anchor) => stored.includes(anchor) && !muted.has(anchor));
    const anchor = lookup[rank];
    return anchor === undefined ? undefined : { anchor, rank };
}
function shellOperator(chars, index, word) {
    const char = chars[index];
    const next = chars[index + 1];
    if (char !== undefined && LIST_SEPARATORS.has(char)) {
        return { ends: "pipeline", length: 1 };
    }
    if (char === PIPE) {
        return next === PIPE
            ? { ends: "pipeline", length: 2 }
            : { ends: "command", length: next === AMPERSAND ? 2 : 1 };
    }
    if (char !== AMPERSAND || next === OUTPUT_REDIRECTION || OPEN_REDIRECTION.test(word)) {
        return undefined;
    }
    return { ends: "pipeline", length: next === AMPERSAND ? 2 : 1 };
}
function shellPipelines(command) {
    const chars = [...command];
    const pipelines = [];
    let commands = [];
    let words = [];
    let word = "";
    let quote;
    const endWord = () => {
        if (word !== "") {
            words.push(word);
            word = "";
        }
    };
    const endCommand = () => {
        endWord();
        if (words.length > 0) {
            commands.push(words);
            words = [];
        }
    };
    const endPipeline = () => {
        endCommand();
        if (commands.length > 0) {
            pipelines.push(commands);
            commands = [];
        }
    };
    for (let index = 0; index < chars.length; index += 1) {
        const char = chars[index];
        if (quote !== undefined) {
            if (char === quote) {
                quote = undefined;
            }
            else {
                word += char;
            }
            continue;
        }
        const operator = shellOperator(chars, index, word);
        if (operator !== undefined) {
            if (operator.ends === "pipeline") {
                endPipeline();
            }
            else {
                endCommand();
            }
            index += operator.length - 1;
        }
        else if (QUOTES.has(char)) {
            quote = char;
        }
        else if (WHITESPACE.test(char)) {
            endWord();
        }
        else {
            word += char;
        }
    }
    endPipeline();
    return pipelines;
}
function closingLines(texts) {
    return { texts, lastIndexes: new Map(texts.map((text, index) => [text, index])) };
}
function indexAfterClosingLine(lines, word, start) {
    const isClosed = (lines.lastIndexes.get(word) ?? -1) >= start;
    return isClosed ? lines.texts.indexOf(word, start) + 1 : start;
}
function withoutHeredocBodies(command) {
    const lines = command.split(NEWLINE);
    const exact = closingLines(lines);
    const untabbed = closingLines(lines.map((line) => line.replace(LEADING_TABS, "")));
    const kept = [];
    let index = 0;
    while (index < lines.length) {
        const line = lines[index];
        kept.push(line);
        index += 1;
        for (const [, tabMark, , word] of line.matchAll(HEREDOC_OPENER)) {
            index = indexAfterClosingLine(tabMark === "" ? exact : untabbed, word, index);
        }
    }
    return kept.join(NEWLINE);
}
function quoteAfter(line, openQuote) {
    let quote = openQuote;
    for (const char of line) {
        if (quote === undefined) {
            quote = QUOTES.has(char) ? char : undefined;
        }
        else if (char === quote) {
            quote = undefined;
        }
    }
    return quote;
}
function withoutCommentLines(command) {
    let quote;
    const lines = command.split(NEWLINE).map((line) => {
        if (quote === undefined && COMMENT_LINE.test(line)) {
            return "";
        }
        quote = quoteAfter(line, quote);
        return line;
    });
    return lines.join(NEWLINE);
}
function withoutCasePatterns(script) {
    return script.replace(QUOTED_TEXT_OR_CASE_ARM, "$<quoted>$<lead>");
}
function indexAfterShellWord(words, start) {
    const word = words[start];
    if (word === undefined) {
        return start;
    }
    if (WORDS_WITHOUT_COMMAND.has(word) || word.startsWith(COMMENT_MARK)) {
        return words.length;
    }
    if (WORDS_BEFORE_COMMAND.has(word)) {
        return start + 1;
    }
    if (word === CASE_START) {
        const subjectEnd = words.indexOf(CASE_SUBJECT_END, start);
        return subjectEnd === -1 ? words.length : subjectEnd + 1;
    }
    if (word === FUNCTION_START || words[start + 1] === FUNCTION_PARENTHESES) {
        return start + 2;
    }
    return word.endsWith(FUNCTION_PARENTHESES) ? start + 1 : start;
}
function withoutShellWords(words) {
    let previous = -1;
    let index = 0;
    while (index > previous) {
        previous = index;
        index = indexAfterWrappers(words, indexAfterShellWord(words, index));
    }
    return words.slice(index);
}
function indexAfterWrappers(words, start) {
    let index = start;
    while (index < words.length) {
        const word = words[index];
        const isPrefix = ENV_ASSIGNMENT.test(word) ||
            COMMAND_WRAPPERS.has(word) ||
            (index > 0 && word.startsWith("-") && COMMAND_WRAPPERS.has(words[index - 1]));
        if (!isPrefix) {
            break;
        }
        index += 1;
    }
    return index;
}
function withoutWrappers(words) {
    const [command, ...rest] = words.slice(indexAfterWrappers(words, 0));
    if (command === undefined) {
        return [];
    }
    return [command.includes(DIRECTORY_SEPARATOR) ? (0, node_path_1.basename)(command) : command, ...rest];
}
function headForms(words) {
    return Array.from({ length: Math.min(exports.MAX_HEAD_WORDS, words.length) }, (_, index) => words.slice(0, index + 1));
}
function commandForms(segment) {
    const words = withoutWrappers(segment);
    const [command, subcommand] = words;
    if (command === undefined) {
        return [];
    }
    const runsAnotherCommand = subcommand !== undefined && (RUNNER_SUBCOMMANDS.get(command) ?? []).includes(subcommand);
    return runsAnotherCommand
        ? [...headForms(words), ...commandForms(words.slice(2))]
        : headForms(words);
}
function joinedWords(words) {
    return words.join(" ");
}
function longestFirst(forms) {
    return [...forms].sort((a, b) => b.length - a.length);
}
function pathArgument(word, projectDir) {
    if (word.startsWith(FLAG_MARK) || !word.includes(DIRECTORY_SEPARATOR) || URL_SCHEME.test(word)) {
        return undefined;
    }
    const path = word.replace(GO_PACKAGE_WILDCARD, "").replace(TRAILING_SEPARATORS, "");
    return path === "" ? undefined : projectRelativePath(path, projectDir);
}
function pathArgumentAnchors(segment, projectDir) {
    const [command, ...argumentWords] = withoutWrappers(segment);
    if (command === undefined || LISTING_COMMANDS.has(command)) {
        return [];
    }
    return argumentWords.flatMap((word) => {
        const path = pathArgument(word, projectDir);
        return path === undefined ? [] : [path, `${path}${DIRECTORY_SEPARATOR}`];
    });
}
function shellScript(words) {
    if (!SHELLS.has(words[0] ?? "")) {
        return undefined;
    }
    let index = 1;
    let option = words[index];
    while (option !== undefined && SHELL_OPTION_MARK.test(option)) {
        if (SHELL_SCRIPT_FLAG.test(option)) {
            return words[index + 1];
        }
        index += SHELL_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
        option = words[index];
    }
    return undefined;
}
function indexAfterOptions(words, start, optionsWithValue) {
    let index = start;
    let option = words[index];
    while (option?.startsWith(FLAG_MARK) === true) {
        index += optionsWithValue.has(option) ? 2 : 1;
        option = words[index];
    }
    return index;
}
function containerExec(words) {
    const tool = CONTAINER_TOOLS.find((candidate) => candidate.words.every((word, index) => words[index] === word));
    if (tool === undefined) {
        return undefined;
    }
    const subcommandIndex = indexAfterOptions(words, tool.words.length, tool.optionsWithValue);
    if (words[subcommandIndex] !== EXEC_SUBCOMMAND) {
        return undefined;
    }
    const containerIndex = indexAfterOptions(words, subcommandIndex + 1, CONTAINER_EXEC_OPTIONS_WITH_VALUE);
    const container = words[containerIndex];
    return container === undefined
        ? undefined
        : {
            head: [...tool.words, EXEC_SUBCOMMAND, container],
            command: words.slice(containerIndex + 1),
        };
}
function nestedCommands(segment, depth) {
    if (depth >= MAX_NESTING_DEPTH) {
        return [];
    }
    const words = withoutWrappers(segment);
    const script = shellScript(words);
    if (script !== undefined) {
        return expandedCommands(script, depth + 1);
    }
    const exec = containerExec(words);
    if (exec === undefined) {
        return [];
    }
    return [exec.head, exec.command, ...nestedCommands(exec.command, depth + 1)];
}
function expandedCommands(command, depth) {
    return shellPipelines(command)
        .flat()
        .flatMap((segment) => [segment, ...nestedCommands(segment, depth)]);
}
function bashLookup(command, projectDir) {
    const commands = expandedCommands(command, 0)
        .filter((segment) => segment.length > 0)
        .slice(0, MAX_COMMAND_SEGMENTS);
    const forms = commands.flatMap(commandForms);
    const anchors = [
        ...new Set([
            ...commands.flatMap((segment) => pathArgumentAnchors(segment, projectDir)),
            ...longestFirst(forms).map(joinedWords),
        ]),
    ];
    if (anchors.length === 0) {
        return undefined;
    }
    return { anchors, tokens: (0, prompt_1.distinctWords)(forms.map(joinedWords).join(" ")) };
}
function projectRelativePath(filePath, projectDir) {
    const path = (0, node_path_1.relative)(projectDir, (0, node_path_1.resolve)(projectDir, filePath));
    if (path === "" || path.startsWith(PARENT_DIRECTORY) || (0, node_path_1.isAbsolute)(path)) {
        return undefined;
    }
    return path.split(node_path_1.sep).join(DIRECTORY_SEPARATOR);
}
function directoryPrefixes(path) {
    const directories = path.split(DIRECTORY_SEPARATOR).slice(0, -1);
    return directories
        .map((_, index) => `${directories.slice(0, index + 1).join(DIRECTORY_SEPARATOR)}/`)
        .reverse();
}
function extensionSuffixes(name) {
    return [...name].flatMap((char, index) => (char === EXTENSION_MARK ? [name.slice(index)] : []));
}
function pathLookup(filePath, projectDir) {
    if (filePath.trim() === "") {
        return undefined;
    }
    const name = (0, node_path_1.basename)(filePath);
    const path = projectRelativePath(filePath, projectDir);
    return {
        paths: path === undefined ? [] : [path],
        names: [name],
        directories: path === undefined ? [] : directoryPrefixes(path),
        extensions: extensionSuffixes(name),
        tokens: (0, prompt_1.distinctWords)(path ?? name),
    };
}
function stringProperty(value, field) {
    if (value === null || typeof value !== "object" || !(field in value)) {
        return undefined;
    }
    const property = value[field];
    return typeof property === "string" ? property : undefined;
}
function endsHead(word) {
    return word.startsWith(FLAG_MARK) || REDIRECTION.test(word);
}
function leadingWords(words) {
    const [command, ...rest] = words.slice(0, exports.MAX_HEAD_WORDS);
    if (command === undefined) {
        return [];
    }
    const firstStop = rest.findIndex(endsHead);
    return [command, ...(firstStop === -1 ? rest : rest.slice(0, firstStop))];
}
function producerWords(toolInput) {
    const command = stringProperty(toolInput, "command");
    if (command === undefined) {
        return undefined;
    }
    const script = withoutCommentLines(withoutHeredocBodies(command)).replaceAll(LINE_CONTINUATION, " ");
    const producer = shellPipelines(withoutCasePatterns(script))
        .map(([first]) => withoutWrappers(withoutShellWords(first ?? [])))
        .filter(([word]) => word !== undefined && !NAVIGATION_COMMANDS.has(word))
        .at(-1);
    return producer === undefined ? undefined : leadingWords(producer);
}
function commandHead(toolInput) {
    const words = producerWords(toolInput);
    return words === undefined ? undefined : joinedWords(words);
}
function failedCommandAnchors(toolInput) {
    const words = producerWords(toolInput) ?? [];
    if (words.length <= 1) {
        return words;
    }
    return longestFirst(commandForms(words))
        .filter((form) => form.length > 1)
        .map(joinedWords);
}
function filesLookup(tool, paths, projectDir) {
    const lookups = paths
        .slice(0, MAX_COMMAND_SEGMENTS)
        .flatMap((path) => pathLookup(path, projectDir) ?? []);
    if (lookups.length === 0) {
        return undefined;
    }
    const pathAnchors = PATH_ANCHOR_CLASSES_CLOSEST_FIRST.flatMap((anchorClass) => lookups.flatMap((lookup) => lookup[anchorClass]));
    return {
        anchors: [...new Set([...pathAnchors, tool])],
        tokens: [...new Set(lookups.flatMap((lookup) => lookup.tokens))],
    };
}
function targetLookup(target, projectDir) {
    switch (target.kind) {
        case "command": {
            const command = stringProperty(target.toolInput, "command");
            return command === undefined ? undefined : bashLookup(command, projectDir);
        }
        case "files":
            return filesLookup(target.tool, target.paths, projectDir);
        case "none":
            return undefined;
    }
}
