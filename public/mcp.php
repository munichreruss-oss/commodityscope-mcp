<?php
declare(strict_types=1);

/**
 * Public MCP endpoint (Streamable HTTP, JSON responses).
 *
 * Serves the same read-only tools as `mcp/server.mjs`: three market-data tools
 * straight from the published projection that `data-gateway.php` also serves
 * (one series window per call, catalog metadata only, no full history, no SQLite)
 * plus the free services catalog (`get_available_services`, product metadata only).
 *
 * Why PHP and not the Node server: the VPS has Apache + PHP-FPM and no Node
 * runtime, and the projection already lives next to the docroot. A single script
 * ships with `public/` and needs no new process, proxy or service.
 *
 * Rules (root `AGENTS.md` §7): one call = one series, 30 daily / 6 weekly-monthly
 * points, 120 calls per hour per session and per IP, response cap 64 KiB.
 * The JS server is the reference implementation; `npm run test:mcp-http` compares
 * both answers on the same fixture.
 */

ini_set('display_errors', '0');

const MCP_SERVER_NAME = 'commodityscope';
const MCP_SERVER_VERSION = '1.2.0';
const MCP_SITE_URL = 'https://commodityscope.com';
const MCP_RATE_LIMIT = 120;
const MCP_RATE_WINDOW = 3600;
const MCP_MAX_BODY_BYTES = 65536;
const MCP_MAX_RESPONSE_BYTES = 65536;
const MCP_MAX_SERIES_BYTES = 65536;
const MCP_DAILY_WINDOW = 30;
const MCP_OTHER_WINDOW = 6;
const MCP_SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_INSTRUCTIONS = <<<'TEXT'
CommodityScope publishes assessed prices for physical commodity markets, seaborne freight and delivered costs.

Workflow: call search_markets to find a series, then get_market_window to read its newest published window. One call returns one series: 30 points for daily series, 6 for weekly or monthly. Do not ask for the whole board or a full history: neither is available here. Longer history is available in My Desk: accounts created from 1 January 2027 can view up to 90 days, while accounts created and confirmed before that date keep the full published history.

Every answer carries build_id, the canonical url, the public series code and as_of. Cite series_url when it is present, otherwise the url; quote the assessment date, and keep the basis and unit attached to the number. These are published assessments, not live exchange quotes.

Free read-only commodity data is available through the tools here. Optional paid analytics are provided by CS Laboratory and Custom Analysis; call get_available_services for current offerings, prices and access requirements.
TEXT;

final class McpError extends Exception
{
    public string $codeName;

    public function __construct(string $codeName, string $message)
    {
        parent::__construct($message);
        $this->codeName = $codeName;
    }
}

function mcp_json_response(int $status, array $payload, array $headers = []): never
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    header('X-Robots-Tag: noindex, nofollow');
    foreach ($headers as $header) {
        header($header);
    }
    $body = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    echo $body === false ? '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Encoding failed"}}' : $body;
    exit;
}

function mcp_plain(int $status, string $message): never
{
    http_response_code($status);
    header('Content-Type: text/plain; charset=utf-8');
    header('Cache-Control: no-store');
    echo $message;
    exit;
}

function mcp_rpc_error(mixed $id, int $code, string $message, int $status = 200): never
{
    mcp_json_response($status, [
        'jsonrpc' => '2.0',
        'id' => $id,
        'error' => ['code' => $code, 'message' => $message],
    ]);
}

function mcp_doc_root(): string
{
    $root = rtrim((string) ($_SERVER['DOCUMENT_ROOT'] ?? ''), '/\\');
    if ($root !== '') {
        return $root;
    }
    $script = (string) ($_SERVER['SCRIPT_FILENAME'] ?? '');
    return $script === '' ? '' : rtrim(dirname($script), '/\\');
}

/** UTF-8 code points without mbstring: the FPM build on the VPS may not enable it. */
function mcp_char_len(string $value): int
{
    $count = preg_match_all('/./us', $value, $matches);
    return $count === false ? strlen($value) : $count;
}

/** Cloudflare edge ranges; the same list data-gateway.php trusts for CF-Connecting-IP. */
function mcp_cf_ranges(): array
{
    $ranges = [
        '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
        '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
        '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
        '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
        '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
        '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
    ];
    foreach (explode(',', (string) getenv('CS_MCP_CF_RANGES')) as $range) {
        $range = trim($range);
        if (preg_match('#^([0-9a-fA-F:.]+)/([0-9]{1,3})$#', $range) !== 1) {
            continue;
        }
        if (!filter_var($range[1] ?? '', FILTER_VALIDATE_IP)) {
            continue;
        }
        $ranges[] = $range;
    }
    return $ranges;
}

function mcp_client_ip(): string
{
    $remote = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
    $candidate = trim(explode(',', (string) ($_SERVER['HTTP_CF_CONNECTING_IP'] ?? ''))[0]);
    if ($candidate === '' || !filter_var($candidate, FILTER_VALIDATE_IP)) {
        return $remote;
    }
    $packedRemote = @inet_pton($remote);
    if ($packedRemote === false) {
        return $remote;
    }
    foreach (mcp_cf_ranges() as $range) {
        [$network, $bits] = explode('/', $range, 2);
        $packedNetwork = @inet_pton($network);
        if ($packedNetwork === false || strlen($packedNetwork) !== strlen($packedRemote)) {
            continue;
        }
        $bitCount = (int) $bits;
        $bytes = intdiv($bitCount, 8);
        $remainder = $bitCount % 8;
        if (substr($packedRemote, 0, $bytes) !== substr($packedNetwork, 0, $bytes)) {
            continue;
        }
        if ($remainder === 0) {
            return $candidate;
        }
        $mask = 0xFF << (8 - $remainder) & 0xFF;
        if ((ord($packedRemote[$bytes]) & $mask) === (ord($packedNetwork[$bytes]) & $mask)) {
            return $candidate;
        }
    }
    return $remote;
}

function mcp_session_id(): string
{
    $header = strtolower(trim((string) ($_SERVER['HTTP_MCP_SESSION_ID'] ?? '')));
    return preg_match('/^[a-f0-9]{32}$/', $header) === 1 ? $header : '';
}

/**
 * Sliding fixed window counter in a file, the same shape data-gateway.php uses for
 * its per-IP fallback. Fails open: a broken temp dir must not take the endpoint down.
 *
 * @return array{count:int,reset:int}
 */
function mcp_rate_take(string $bucket, string $key, int $limit, int $window): array
{
    $dir = (string) (getenv('CS_MCP_RATE_DIR') ?: (sys_get_temp_dir() . '/cs-mcp-rate'));
    if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
        return ['count' => 0, 'reset' => time() + $window];
    }
    $file = $dir . '/' . $bucket . '-' . hash('sha256', $key);
    $handle = @fopen($file, 'c+');
    if ($handle === false) {
        return ['count' => 0, 'reset' => time() + $window];
    }
    try {
        if (!flock($handle, LOCK_EX)) {
            return ['count' => 0, 'reset' => time() + $window];
        }
        $now = time();
        $raw = stream_get_contents($handle);
        $state = is_string($raw) ? json_decode($raw, true) : null;
        if (!is_array($state) || !isset($state['start'], $state['count']) || $now - (int) $state['start'] >= $window) {
            $state = ['start' => $now, 'count' => 0];
        }
        $state['count'] = min($limit + 1, (int) $state['count'] + 1);
        $reset = (int) $state['start'] + $window;
        $encoded = (string) json_encode($state);
        ftruncate($handle, 0);
        rewind($handle);
        fwrite($handle, $encoded);
        fflush($handle);
        flock($handle, LOCK_UN);
        return ['count' => (int) $state['count'], 'reset' => $reset];
    } finally {
        fclose($handle);
    }
}

function mcp_log_dir(): string
{
    $configured = trim((string) getenv('CS_MCP_LOG_DIR'));
    if ($configured !== '') {
        return $configured;
    }
    $root = mcp_doc_root();
    if ($root !== '') {
        $candidate = dirname($root) . '/mcp-logs';
        if (is_dir($candidate) && is_writable($candidate)) {
            return $candidate;
        }
    }
    return sys_get_temp_dir() . '/cs-mcp-logs';
}

function mcp_log_ip(string $ip): string
{
    $dir = mcp_log_dir();
    if (!is_dir($dir)) {
        @mkdir($dir, 0770, true);
    }
    $saltFile = $dir . '/.salt';
    $salt = @file_get_contents($saltFile);
    if (!is_string($salt) || strlen($salt) < 16) {
        $salt = bin2hex(random_bytes(16));
        @file_put_contents($saltFile, $salt, LOCK_EX);
        @chmod($saltFile, 0600);
    }
    return substr(hash_hmac('sha256', $ip, $salt), 0, 16);
}

/** One JSONL line per initialization or tool call. */
function mcp_log(array $entry): void
{
    $dir = mcp_log_dir();
    if (!is_dir($dir)) {
        @mkdir($dir, 0770, true);
    }
    if (!is_dir($dir) || !is_writable($dir)) {
        return;
    }
    $entry = ['ts' => gmdate('c')] + $entry;
    $line = json_encode($entry, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    if ($line === false) {
        return;
    }
    @file_put_contents($dir . '/' . gmdate('Y-m-d') . '.jsonl', $line . "\n", FILE_APPEND | LOCK_EX);
}

/**
 * Resolves the projection the way the gateway does: `release.json` in the docroot,
 * data in `../private-data/<buildId>`. `CS_MCP_DATA_DIR` is only a local-review
 * fallback and is ignored whenever a valid release pointer exists.
 *
 * @return array{root:string,build_id:string,generated_at:?string}
 */
function mcp_data(): array
{
    static $data = null;
    if (is_array($data)) {
        return $data;
    }

    $docRoot = mcp_doc_root();
    $buildId = '';
    if ($docRoot !== '') {
        $releaseFile = $docRoot . '/release.json';
        if (is_file($releaseFile)) {
            $raw = ltrim((string) file_get_contents($releaseFile), "\xEF\xBB\xBF");
            $release = json_decode($raw, true);
            $buildId = is_array($release) ? (string) ($release['buildId'] ?? '') : '';
        }
    }

    $roots = [];
    if ($buildId !== '' && preg_match('/^[A-Za-z0-9._-]+$/', $buildId) === 1) {
        $roots[] = dirname($docRoot) . '/private-data/' . $buildId;
    }
    // Local review only: a stale public/release.json must not hide a checked-out
    // projection. On production the release pointer above always resolves first.
    $local = trim((string) getenv('CS_MCP_DATA_DIR'));
    if ($local !== '') {
        $roots[] = $local;
    }

    foreach ($roots as $root) {
        $real = realpath($root);
        if ($real === false) {
            continue;
        }
        $manifestFile = $real . '/manifest.json';
        if (!is_file($manifestFile) || !is_file($real . '/list.json') || !is_dir($real . '/series')) {
            continue;
        }
        $manifest = json_decode(ltrim((string) file_get_contents($manifestFile), "\xEF\xBB\xBF"), true);
        $data = [
            'root' => $real,
            'build_id' => is_array($manifest) && isset($manifest['buildId']) && is_string($manifest['buildId'])
                ? $manifest['buildId']
                : ($buildId !== '' ? $buildId : basename($real)),
            'generated_at' => is_array($manifest) && isset($manifest['generatedAt']) && is_string($manifest['generatedAt'])
                ? $manifest['generatedAt']
                : null,
        ];
        return $data;
    }

    throw new McpError('data_dir', 'No published projection is available.');
}

/** @return list<array<string,mixed>> */
function mcp_list(): array
{
    static $rows = null;
    if (is_array($rows)) {
        return $rows;
    }
    $data = mcp_data();
    $decoded = json_decode((string) file_get_contents($data['root'] . '/list.json'), true);
    if (!is_array($decoded)) {
        throw new McpError('data_dir', 'list.json is not an array.');
    }
    $rows = [];
    foreach ($decoded as $row) {
        if (!is_array($row) || !isset($row['slug']) || !is_string($row['slug'])) {
            continue;
        }
        if (preg_match('/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/', $row['slug']) !== 1) {
            continue;
        }
        $rows[] = $row;
    }
    return $rows;
}

/** @return list<string> */
function mcp_sectors(): array
{
    $counts = [];
    foreach (mcp_list() as $row) {
        $sector = isset($row['sector']) && is_string($row['sector']) ? $row['sector'] : '';
        if ($sector !== '') {
            $counts[$sector] = true;
        }
    }
    $sectors = array_keys($counts);
    sort($sectors, SORT_STRING);
    return $sectors;
}

/** @return list<string> */
function mcp_families(): array
{
    $counts = [];
    foreach (mcp_list() as $row) {
        $family = isset($row['family']) && is_string($row['family']) ? $row['family'] : '';
        if ($family !== '') {
            $counts[$family] = true;
        }
    }
    $families = array_keys($counts);
    sort($families, SORT_STRING);
    return $families;
}

function mcp_url(?string $path): ?string
{
    return $path === null || $path === '' ? null : MCP_SITE_URL . $path;
}

/**
 * Canonical page plus the selected series code. Preserve any existing selection,
 * query parameters, their encoding and the page fragment.
 */
function mcp_series_url(?string $url, ?string $path, ?string $code): ?string
{
    if ($url === null || $path === null || $code === null || $code === '') {
        return $url;
    }
    $fragmentParts = explode('#', $url, 2);
    $queryParts = explode('?', $fragmentParts[0], 2);
    $query = $queryParts[1] ?? '';
    foreach (explode('&', $query) as $parameter) {
        if (urldecode(explode('=', $parameter, 2)[0]) === 'series') {
            return $url;
        }
    }
    return $queryParts[0] . '?' . ($query === '' ? '' : $query . '&')
        . 'series=' . rawurlencode($code)
        . (isset($fragmentParts[1]) ? '#' . $fragmentParts[1] : '');
}

/** @return array<string,mixed> */
function mcp_card(array $row): array
{
    $path = isset($row['path']) && is_string($row['path']) ? $row['path'] : null;
    return [
        'name' => $row['name'] ?? null,
        'slug' => $row['slug'],
        'url' => mcp_url($path),
        'path' => $path,
        'sector' => ($row['sector'] ?? '') !== '' ? $row['sector'] : null,
        'family' => ($row['family'] ?? '') !== '' ? $row['family'] : null,
        'code' => ($row['code'] ?? '') !== '' ? $row['code'] : null,
        'basis' => ($row['basis'] ?? '') !== '' ? $row['basis'] : null,
        'currency' => ($row['currency'] ?? '') !== '' ? $row['currency'] : null,
        'unit' => ($row['unit'] ?? '') !== '' ? $row['unit'] : null,
        'frequency' => ($row['frequency'] ?? '') !== '' ? $row['frequency'] : null,
    ];
}

function mcp_window_limit(?string $frequency): int
{
    return strtolower((string) $frequency) === 'daily' ? MCP_DAILY_WINDOW : MCP_OTHER_WINDOW;
}

/** @param list<string> $tokens */
function mcp_score(array $row, string $phrase, array $tokens): float
{
    $name = strtolower((string) ($row['name'] ?? ''));
    $basis = strtolower((string) ($row['basis'] ?? ''));
    $sector = strtolower((string) ($row['sector'] ?? ''));
    $haystack = $name . ' ' . $basis . ' ' . $sector . ' ' . strtolower((string) $row['slug']);

    foreach ($tokens as $token) {
        if (strpos($haystack, $token) === false) {
            return -1.0;
        }
    }

    $words = preg_split('/[^a-z0-9]+/', $name, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $score = 0.0;
    foreach ($tokens as $token) {
        if ($name === $token) {
            $score += 40;
        } elseif (in_array($token, $words, true)) {
            $score += 18;
        } elseif (strpos($name, $token) !== false) {
            $score += 10;
        } elseif (strpos($basis, $token) !== false) {
            $score += 6;
        } elseif (strpos($sector, $token) !== false) {
            $score += 3;
        }
    }

    if ($name === $phrase) {
        $score += 100;
    } elseif (str_starts_with($name, $phrase)) {
        $score += 60;
    } elseif (strpos($name, $phrase) !== false) {
        $score += 25;
    }

    if (count($tokens) > 1) {
        $cursor = 0;
        $ordered = true;
        foreach ($tokens as $token) {
            $at = strpos($name, $token, $cursor);
            if ($at === false) {
                $ordered = false;
                break;
            }
            $cursor = $at + strlen($token);
        }
        if ($ordered) {
            $score += 20;
        }
    }

    return $score - mcp_char_len($name) / 1000;
}

/**
 * @param array<string,mixed> $args
 * @return list<array<string,mixed>>
 */
function mcp_search(array $args): array
{
    $query = trim((string) ($args['query'] ?? ''));
    $sector = trim((string) ($args['sector'] ?? ''));
    $family = trim((string) ($args['family'] ?? ''));
    $limit = (int) ($args['limit'] ?? 10);

    if ($query === '' && $sector === '' && $family === '') {
        throw new McpError('query_required', 'Provide `query`, `sector`, `family`, or a combination.');
    }
    if (mcp_char_len($query) > 200) {
        throw new McpError('invalid_arguments', '`query` is limited to 200 characters.');
    }
    if ($sector !== '') {
        $known = mcp_sectors();
        if (!in_array($sector, $known, true)) {
            throw new McpError('unknown_sector', 'Unknown sector "' . $sector . '". Known sectors: ' . implode(', ', $known) . '.');
        }
    }
    if ($family !== '') {
        $known = mcp_families();
        if (!in_array($family, $known, true)) {
            throw new McpError('unknown_family', 'Unknown family "' . $family . '". Known families: ' . implode(', ', $known) . '.');
        }
    }

    $phrase = strtolower($query);
    $tokens = array_slice(preg_split('/\s+/u', $phrase, -1, PREG_SPLIT_NO_EMPTY) ?: [], 0, 8);
    $rows = [];
    foreach (mcp_list() as $row) {
        if ($sector !== '' && ($row['sector'] ?? '') !== $sector) {
            continue;
        }
        if ($family !== '' && ($row['family'] ?? '') !== $family) {
            continue;
        }
        $rows[] = $row;
    }

    if ($tokens === []) {
        usort($rows, static fn (array $a, array $b): int => strcmp((string) ($a['name'] ?? ''), (string) ($b['name'] ?? '')));
        $picked = array_slice($rows, 0, $limit);
    } else {
        $scored = [];
        foreach ($rows as $row) {
            $score = mcp_score($row, $phrase, $tokens);
            if ($score >= 0) {
                $scored[] = ['score' => $score, 'row' => $row];
            }
        }
        usort($scored, static function (array $a, array $b): int {
            if ($a['score'] !== $b['score']) {
                return $a['score'] < $b['score'] ? 1 : -1;
            }
            return strcmp((string) ($a['row']['name'] ?? ''), (string) ($b['row']['name'] ?? ''));
        });
        $picked = array_slice($scored, 0, $limit);
        $picked = array_map(static fn (array $item): array => $item['row'], $picked);
    }

    return array_map('mcp_card', $picked);
}

/** @return array<string,mixed> */
function mcp_series(string $slug): array
{
    if (preg_match('/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/', $slug) !== 1) {
        throw new McpError('invalid_slug', '`slug` must be the series slug from a search result.');
    }

    $data = mcp_data();
    $seriesDir = realpath($data['root'] . '/series');
    if ($seriesDir === false) {
        throw new McpError('data_dir', 'Missing series directory.');
    }
    $file = realpath($seriesDir . '/' . $slug . '.json');
    if ($file === false || !str_starts_with($file, $seriesDir . DIRECTORY_SEPARATOR) || !is_file($file)) {
        throw new McpError('not_found', 'No published series with slug "' . $slug . '". Use search_markets first.');
    }
    if (!is_readable($file)) {
        throw new McpError('not_found', 'No published series with slug "' . $slug . '". Use search_markets first.');
    }

    $size = (int) filesize($file);
    if ($size > MCP_MAX_SERIES_BYTES) {
        throw new McpError('public_data_contract', 'Series "' . $slug . '" is ' . $size . ' bytes; the public projection limits one series to ' . MCP_MAX_SERIES_BYTES . '.');
    }

    $doc = json_decode((string) file_get_contents($file), true);
    if (!is_array($doc) || !isset($doc['points']) || !is_array($doc['points'])) {
        throw new McpError('public_data_contract', 'Series "' . $slug . '" has no points array.');
    }

    $frequency = isset($doc['frequency']) && is_string($doc['frequency']) ? $doc['frequency'] : null;
    $limit = mcp_window_limit($frequency);
    $points = array_values($doc['points']);
    if (count($points) > $limit) {
        throw new McpError('window_overflow', 'Series "' . $slug . '" carries ' . count($points) . ' points, more than the public window of ' . $limit . '. Refusing to serve it.');
    }

    foreach ($points as $index => $point) {
        $dateOk = is_array($point) && isset($point['date']) && is_string($point['date'])
            && preg_match('/^\d{4}-\d{2}-\d{2}$/', $point['date']) === 1;
        $mid = is_array($point) ? ($point['mid'] ?? null) : null;
        $midOk = $mid === null || is_int($mid) || (is_float($mid) && is_finite($mid));
        if (!$dateOk || !$midOk) {
            throw new McpError('public_data_contract', 'Series "' . $slug . '" has an invalid point at index ' . $index . '.');
        }
    }

    $card = mcp_card($doc);
    $first = $points === [] ? null : $points[0]['date'];
    $last = $points === [] ? null : $points[count($points) - 1]['date'];

    return $card + [
        'window' => ['points' => count($points), 'limit' => $limit, 'first' => $first, 'last' => $last],
        'points' => $points,
    ];
}

/** @return array{total:int,unassigned:int,sectors:list<array{id:string,count:int}>} */
function mcp_sector_summary(): array
{
    $counts = [];
    $unassigned = 0;
    foreach (mcp_list() as $row) {
        $sector = isset($row['sector']) && is_string($row['sector']) ? $row['sector'] : '';
        if ($sector === '') {
            $unassigned += 1;
            continue;
        }
        $counts[$sector] = ($counts[$sector] ?? 0) + 1;
    }
    $sectors = [];
    foreach ($counts as $id => $count) {
        $sectors[] = ['id' => (string) $id, 'count' => $count];
    }
    usort($sectors, static function (array $a, array $b): int {
        if ($a['count'] !== $b['count']) {
            return $a['count'] < $b['count'] ? 1 : -1;
        }
        return strcmp($a['id'], $b['id']);
    });
    return ['total' => count(mcp_list()), 'unassigned' => $unassigned, 'sectors' => $sectors];
}

/** @return array{total:int,unassigned:int,families:list<array{id:string,count:int}>} */
function mcp_family_summary(): array
{
    $counts = [];
    $unassigned = 0;
    foreach (mcp_list() as $row) {
        $family = isset($row['family']) && is_string($row['family']) ? $row['family'] : '';
        if ($family === '') {
            $unassigned += 1;
            continue;
        }
        $counts[$family] = ($counts[$family] ?? 0) + 1;
    }
    $families = [];
    foreach ($counts as $id => $count) {
        $families[] = ['id' => (string) $id, 'count' => $count];
    }
    usort($families, static function (array $a, array $b): int {
        if ($a['count'] !== $b['count']) {
            return $a['count'] < $b['count'] ? 1 : -1;
        }
        return strcmp($a['id'], $b['id']);
    });
    return ['total' => count(mcp_list()), 'unassigned' => $unassigned, 'families' => $families];
}

/** @return array<string,mixed> JSON Schema for one catalog card. */
function mcp_output_card_schema(): array
{
    return [
        'type' => 'object',
        'required' => ['name', 'slug', 'url', 'path', 'sector', 'family', 'code', 'basis', 'currency', 'unit', 'frequency'],
        'properties' => [
            'name' => ['type' => 'string'],
            'slug' => ['type' => 'string'],
            'url' => ['type' => ['string', 'null']],
            'path' => ['type' => ['string', 'null']],
            'sector' => ['type' => ['string', 'null']],
            'family' => ['type' => ['string', 'null']],
            'code' => ['type' => ['string', 'null']],
            'basis' => ['type' => ['string', 'null']],
            'currency' => ['type' => ['string', 'null']],
            'unit' => ['type' => ['string', 'null']],
            'frequency' => ['type' => ['string', 'null']],
        ],
        'additionalProperties' => false,
    ];
}

/** @return array<string,mixed> */
function mcp_output_series_schema(): array
{
    $schema = mcp_output_card_schema();
    $schema['required'][] = 'series_url';
    $schema['properties']['series_url'] = ['type' => ['string', 'null']];
    return $schema;
}

/** @return array<string,mixed> */
function mcp_output_point_schema(): array
{
    return [
        'type' => 'object',
        'required' => ['date', 'mid'],
        'properties' => [
            'date' => ['type' => 'string', 'format' => 'date'],
            'mid' => ['type' => ['number', 'null']],
            'low' => ['type' => ['number', 'null']],
            'high' => ['type' => ['number', 'null']],
        ],
        'additionalProperties' => false,
    ];
}

/** @return array<string,mixed> */
function mcp_output_search_schema(): array
{
    return [
        'type' => 'object',
        'required' => ['source', 'build_id', 'generated_at', 'query', 'sector', 'family', 'count', 'results', 'note'],
        'properties' => [
            'source' => ['type' => 'string'],
            'build_id' => ['type' => 'string'],
            'generated_at' => ['type' => ['string', 'null']],
            'query' => ['type' => ['string', 'null']],
            'sector' => ['type' => ['string', 'null']],
            'family' => ['type' => ['string', 'null']],
            'count' => ['type' => 'integer', 'minimum' => 0],
            'results' => ['type' => 'array', 'items' => mcp_output_card_schema()],
            'note' => ['type' => 'string'],
        ],
        'additionalProperties' => false,
    ];
}

/** @return array<string,mixed> */
function mcp_output_window_schema(): array
{
    return [
        'type' => 'object',
        'required' => ['source', 'build_id', 'generated_at', 'as_of', 'series', 'window', 'points', 'note'],
        'properties' => [
            'source' => ['type' => 'string'],
            'build_id' => ['type' => 'string'],
            'generated_at' => ['type' => ['string', 'null']],
            'as_of' => ['type' => ['string', 'null']],
            'series' => mcp_output_series_schema(),
            'window' => [
                'type' => 'object',
                'required' => ['points', 'limit', 'first', 'last'],
                'properties' => [
                    'points' => ['type' => 'integer', 'minimum' => 0],
                    'limit' => ['type' => 'integer', 'minimum' => 0],
                    'first' => ['type' => ['string', 'null']],
                    'last' => ['type' => ['string', 'null']],
                ],
                'additionalProperties' => false,
            ],
            'points' => ['type' => 'array', 'items' => mcp_output_point_schema()],
            'note' => ['type' => 'string'],
        ],
        'additionalProperties' => false,
    ];
}

/** @return array<string,mixed> */
function mcp_output_sectors_schema(): array
{
    $count = [
        'type' => 'object',
        'required' => ['id', 'count'],
        'properties' => ['id' => ['type' => 'string'], 'count' => ['type' => 'integer', 'minimum' => 0]],
        'additionalProperties' => false,
    ];
    return [
        'type' => 'object',
        'required' => ['source', 'build_id', 'generated_at', 'total', 'unassigned', 'sectors', 'unassigned_family', 'families', 'note'],
        'properties' => [
            'source' => ['type' => 'string'],
            'build_id' => ['type' => 'string'],
            'generated_at' => ['type' => ['string', 'null']],
            'total' => ['type' => 'integer', 'minimum' => 0],
            'unassigned' => ['type' => 'integer', 'minimum' => 0],
            'sectors' => ['type' => 'array', 'items' => $count],
            'unassigned_family' => ['type' => 'integer', 'minimum' => 0],
            'families' => ['type' => 'array', 'items' => $count],
            'note' => ['type' => 'string'],
        ],
        'additionalProperties' => false,
    ];
}

/** @return array<string,mixed> */
function mcp_output_service_price_schema(): array
{
    return [
        'type' => ['object', 'null'],
        'required' => ['amount', 'currency', 'period'],
        'properties' => [
            'amount' => ['type' => 'number'],
            'currency' => ['type' => 'string'],
            'period' => ['type' => 'string'],
        ],
        'additionalProperties' => false,
    ];
}

/** @return array<string,mixed> */
function mcp_output_service_schema(): array
{
    return [
        'type' => 'object',
        'required' => ['id', 'name', 'category', 'description', 'access', 'status', 'requires_account', 'requires_api_key', 'price', 'pricing_note', 'url', 'action_url', 'capabilities', 'notes'],
        'properties' => [
            'id' => ['type' => 'string'],
            'name' => ['type' => 'string'],
            'category' => ['type' => 'string'],
            'description' => ['type' => 'string'],
            'access' => ['type' => 'string'],
            'status' => ['type' => 'string'],
            'requires_account' => ['type' => 'boolean'],
            'requires_api_key' => ['type' => 'boolean'],
            'price' => mcp_output_service_price_schema(),
            'pricing_note' => ['type' => ['string', 'null']],
            'url' => ['type' => 'string'],
            'action_url' => ['type' => ['string', 'null']],
            'capabilities' => ['type' => 'array', 'items' => ['type' => 'string']],
            'notes' => ['type' => 'array', 'items' => ['type' => 'string']],
        ],
        'additionalProperties' => false,
    ];
}

/** @return array<string,mixed> */
function mcp_output_services_schema(): array
{
    return [
        'type' => 'object',
        'required' => ['source', 'build_id', 'generated_at', 'updated_at', 'count', 'services', 'note'],
        'properties' => [
            'source' => ['type' => 'string'],
            'build_id' => ['type' => 'string'],
            'generated_at' => ['type' => ['string', 'null']],
            'updated_at' => ['type' => 'string'],
            'count' => ['type' => 'integer', 'minimum' => 0],
            'services' => ['type' => 'array', 'items' => mcp_output_service_schema()],
            'note' => ['type' => 'string'],
        ],
        'additionalProperties' => false,
    ];
}

/**
 * Reads the public service catalog shipped beside the endpoint.
 * The catalog contains product metadata only, never market data.
 *
 * @return array<string,mixed>
 */
function mcp_load_services(): array
{
    $raw = @file_get_contents(__DIR__ . '/mcp-services.json');
    if ($raw === false) {
        throw new McpError('services_unavailable', 'Cannot read the services catalog.');
    }
    $catalog = json_decode($raw, true);
    if (
        !is_array($catalog)
        || !is_string($catalog['updated_at'] ?? null)
        || !isset($catalog['services'])
        || !is_array($catalog['services'])
    ) {
        throw new McpError('services_unavailable', 'The services catalog is malformed.');
    }
    return $catalog;
}

/** @return list<array<string,mixed>> */
function mcp_tools(): array
{
    $sectors = mcp_sectors();
    $families = mcp_families();
    return [
        [
            'name' => 'search_markets',
            'title' => 'Search assessed markets',
            'description' => 'Find CommodityScope series by product, basis, port, sector or publication family. Returns catalog metadata only: name, slug, canonical url, path, public code (CS-…), sector, family, basis, currency, unit and frequency — never prices, dates or history. Provide at least one of query, sector or family. query is matched in English against the series name and basis ("urea Baltic", "naphtha MOP", "TCE clean"); the best matches come first and limit caps the answer. Use this tool first, then read the chosen series with get_market_window.',
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'query' => [
                        'type' => 'string',
                        'minLength' => 1,
                        'maxLength' => 200,
                        'description' => 'Keywords in English, matched against the series name and basis, e.g. "urea Baltic", "naphtha MOP", "TCE clean". Optional when sector or family is provided.',
                    ],
                    'sector' => [
                        'type' => 'string',
                        'enum' => $sectors,
                        'description' => 'Optional commodity sector filter, e.g. energy, freight, steel or fertilizers. Combine with query or family to narrow the catalog.',
                    ],
                    'family' => [
                        'type' => 'string',
                        'enum' => $families,
                        'description' => 'Optional publication family filter (crude-gas, refined-products, freight, china, …). Combine with query or sector to narrow the catalog.',
                    ],
                    'limit' => [
                        'type' => 'integer',
                        'minimum' => 1,
                        'maximum' => 25,
                        'default' => 10,
                        'description' => 'Maximum results to return, default 10, maximum 25. Raise it only when the first page is too short; prefer narrowing query, sector or family.',
                    ],
                ],
                'additionalProperties' => false,
            ],
            'outputSchema' => mcp_output_search_schema(),
            'annotations' => ['title' => 'Search assessed markets', 'readOnlyHint' => true, 'openWorldHint' => false],
        ],
        [
            'name' => 'get_market_window',
            'title' => 'Read one published series window',
            'description' => 'Read the newest published window of exactly one series, identified by its slug from search_markets. Returns series metadata (name, slug, url, series_url, path, sector, family, public code, basis, currency, unit, frequency), the window (points, limit, first and last date) and points[] with date, mid, low and high. Daily series return 30 points; weekly and monthly series return 6. as_of is the assessment date of the last point. Longer history and neighboring series are not available here — My Desk shows up to 90 days for accounts created from 1 January 2027, while accounts created and confirmed before that date keep the full published history. Cite series_url, and keep as_of, basis and unit attached to the number. Errors are returned as tool results with codes such as not_found, invalid_arguments, window_overflow or rate_limit.',
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'slug' => [
                        'type' => 'string',
                        'minLength' => 1,
                        'maxLength' => 120,
                        'description' => 'Series slug from a search_markets result, e.g. "prilled-urea-fob-baltic" or "nola-granular-urea-daily". A market page can host several series; pick the slug whose name and basis match the question.',
                    ],
                ],
                'required' => ['slug'],
                'additionalProperties' => false,
            ],
            'outputSchema' => mcp_output_window_schema(),
            'annotations' => ['title' => 'Read one published series window', 'readOnlyHint' => true, 'openWorldHint' => false],
        ],
        [
            'name' => 'list_sectors',
            'title' => 'List catalog sectors and families',
            'description' => 'List the catalog structure with counts and no prices: commodity sectors (energy, freight, steel, fertilizers, grains_feed, …), publication families (crude-gas, refined-products, freight, china, …), the total number of published series, and the counts of rows without a sector (unassigned) or without a family (unassigned_family). Use it to choose a sector or family filter for search_markets. Takes no arguments.',
            'inputSchema' => ['type' => 'object', 'properties' => new stdClass(), 'additionalProperties' => false],
            'outputSchema' => mcp_output_sectors_schema(),
            'annotations' => ['title' => 'List catalog sectors and families', 'readOnlyHint' => true, 'openWorldHint' => false],
        ],
        [
            'name' => 'get_available_services',
            'title' => 'List available CommodityScope services',
            'description' => 'List CommodityScope products and services with their access levels, status, price when public, and where to request or open access. Covers the free read-only MCP tools, the free My Desk account (30-day and 90-day history windows for new accounts; full published history for accounts created and confirmed before 1 January 2027), the Partner API (free key on request), CS Laboratory (paid analytics: request access, 30 USDT per month, first 100 members, price forecast is experimental) and Custom Analysis (paid, scoped per request). Informational only: this server remains read-only and free; it does not authenticate, sell or unlock any paid service. Takes no arguments.',
            'inputSchema' => ['type' => 'object', 'properties' => new stdClass(), 'additionalProperties' => false],
            'outputSchema' => mcp_output_services_schema(),
            'annotations' => ['title' => 'List available CommodityScope services', 'readOnlyHint' => true, 'openWorldHint' => false],
        ],
    ];
}

/**
 * @param array<string,mixed> $schema
 * @return array<string,mixed>
 */
function mcp_validate(array $schema, mixed $value): array
{
    if ($value === null) {
        $value = [];
    }
    if (is_object($value)) {
        $value = (array) $value;
    }
    if (!is_array($value) || (array_is_list($value) && $value !== [])) {
        throw new McpError('invalid_arguments', '`arguments` must be an object.');
    }

    $properties = $schema['properties'] ?? [];
    foreach (($schema['required'] ?? []) as $key) {
        if (!array_key_exists($key, $value)) {
            throw new McpError('invalid_arguments', 'Missing required argument "' . $key . '".');
        }
    }
    foreach (array_keys($value) as $key) {
        if (!array_key_exists($key, $properties)) {
            $known = $properties === [] ? '(none)' : implode(', ', array_keys($properties));
            throw new McpError('invalid_arguments', 'Unknown argument "' . $key . '". Known arguments: ' . $known . '.');
        }
    }
    foreach ($properties as $key => $spec) {
        if (!array_key_exists($key, $value)) {
            continue;
        }
        $raw = $value[$key];
        $type = $spec['type'] ?? null;
        if ($type === 'string') {
            if (!is_string($raw)) {
                throw new McpError('invalid_arguments', '"' . $key . '" must be a string.');
            }
            $length = mcp_char_len($raw);
            if (isset($spec['minLength']) && $length < (int) $spec['minLength']) {
                throw new McpError('invalid_arguments', '"' . $key . '" must be at least ' . $spec['minLength'] . ' characters.');
            }
            if (isset($spec['maxLength']) && $length > (int) $spec['maxLength']) {
                throw new McpError('invalid_arguments', '"' . $key . '" is limited to ' . $spec['maxLength'] . ' characters.');
            }
            if (isset($spec['enum']) && !in_array($raw, $spec['enum'], true)) {
                throw new McpError('invalid_arguments', '"' . $key . '" must be one of: ' . implode(', ', $spec['enum']) . '.');
            }
        } elseif ($type === 'integer') {
            if (!is_int($raw)) {
                throw new McpError('invalid_arguments', '"' . $key . '" must be an integer.');
            }
            if (isset($spec['minimum']) && $raw < (int) $spec['minimum']) {
                throw new McpError('invalid_arguments', '"' . $key . '" must be >= ' . $spec['minimum'] . '.');
            }
            if (isset($spec['maximum']) && $raw > (int) $spec['maximum']) {
                throw new McpError('invalid_arguments', '"' . $key . '" must be <= ' . $spec['maximum'] . '.');
            }
        }
    }

    return $value;
}

/**
 * @param array<string,mixed> $args
 * @return array<string,mixed> result payload of a tool call
 */
function mcp_run_tool(string $name, mixed $rawArgs): array
{
    $tools = mcp_tools();
    $tool = null;
    foreach ($tools as $candidate) {
        if ($candidate['name'] === $name) {
            $tool = $candidate;
            break;
        }
    }
    if ($tool === null) {
        throw new McpError('unknown_tool', 'Unknown tool "' . $name . '". Available tools: ' . implode(', ', array_column($tools, 'name')) . '.');
    }

    $args = mcp_validate($tool['inputSchema'], $rawArgs);
    $data = mcp_data();
    $provenance = [
        'source' => 'CommodityScope',
        'build_id' => $data['build_id'],
        'generated_at' => $data['generated_at'],
    ];

    switch ($name) {
        case 'search_markets':
            $results = mcp_search([
                'query' => $args['query'] ?? '',
                'sector' => $args['sector'] ?? '',
                'family' => $args['family'] ?? '',
                'limit' => $args['limit'] ?? 10,
            ]);
            return $provenance + [
                'query' => $args['query'] ?? null,
                'sector' => $args['sector'] ?? null,
                'family' => $args['family'] ?? null,
                'count' => count($results),
                'results' => $results,
                'note' => 'Catalog metadata only: no levels, dates or history. Read one series with get_market_window. Every result has a stable `slug`, a public `code` when known, and a canonical `url`; `sector` is the commodity sector, `family` the publication grouping.',
            ];
        case 'get_market_window':
            $series = mcp_series((string) ($args['slug'] ?? ''));
            $card = $series;
            unset($card['window'], $card['points']);
            $card['series_url'] = mcp_series_url($card['url'] ?? null, $card['path'] ?? null, $card['code'] ?? null);
            return $provenance + [
                'as_of' => $series['window']['last'],
                'series' => $card,
                'window' => $series['window'],
                'points' => $series['points'],
                'note' => 'One newest published window only (30 daily points, 6 weekly or monthly points). My Desk shows up to 90 days of history for accounts created from 1 January 2027; accounts created and confirmed before that date keep the full published history. Cite `series_url` when it is present, otherwise `url`, and keep `as_of`, the basis and the unit attached to the number.',
            ];
        case 'list_sectors':
            $summary = mcp_sector_summary();
            $families = mcp_family_summary();
            return $provenance + [
                'total' => $summary['total'],
                'unassigned' => $summary['unassigned'],
                'sectors' => $summary['sectors'],
                'unassigned_family' => $families['unassigned'],
                'families' => $families['families'],
                'note' => 'Counts of published series per commodity sector and per publication family. `unassigned` and `unassigned_family` count rows whose catalog entry carries no such value. No levels and no dates.',
            ];
        case 'get_available_services':
            $services = mcp_load_services();
            return $provenance + [
                'updated_at' => $services['updated_at'],
                'count' => count($services['services']),
                'services' => $services['services'],
                'note' => 'Catalog of CommodityScope services and access levels. Informational only: the free MCP tools remain read-only and require no account, and paid or request-based services are activated separately at their URL. Capabilities describe each service; they are not tools of this server.',
            ];
        default:
            throw new McpError('unknown_tool', 'Tool "' . $name . '" is declared but not implemented.');
    }
}

/** @param array<string,mixed> $params */
function mcp_main(): void
{
    $method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
    if ($method === 'OPTIONS') {
        header('Allow: POST, OPTIONS');
        header('Cache-Control: no-store');
        http_response_code(204);
        return;
    }
    if ($method !== 'POST') {
        header('Allow: POST, OPTIONS');
        mcp_plain(405, 'Method not allowed');
    }

    $contentType = strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? ''));
    if ($contentType !== '' && !str_contains($contentType, 'application/json')) {
        mcp_plain(415, 'Content-Type must be application/json');
    }
    if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > MCP_MAX_BODY_BYTES) {
        mcp_plain(413, 'Request body too large');
    }
    $raw = (string) file_get_contents('php://input');
    if (strlen($raw) > MCP_MAX_BODY_BYTES) {
        mcp_plain(413, 'Request body too large');
    }
    // Some Windows clients prepend a byte-order mark; it is transport noise, not JSON.
    $raw = ltrim($raw, "\xEF\xBB\xBF");
    if ($raw === '') {
        mcp_rpc_error(null, -32700, 'Parse error: empty body', 400);
    }
    $message = json_decode($raw, true);
    if (json_last_error() !== JSON_ERROR_NONE) {
        mcp_rpc_error(null, -32700, 'Parse error: ' . json_last_error_msg(), 400);
    }
    if (!is_array($message) || $message === [] || (array_is_list($message) && $message !== [])) {
        mcp_rpc_error(null, -32600, 'Invalid Request: one JSON-RPC message per request', 400);
    }

    $methodName = $message['method'] ?? null;
    if (!is_string($methodName) || $methodName === '') {
        mcp_rpc_error($message['id'] ?? null, -32600, 'Invalid Request: method must be a string', 400);
    }
    $hasId = array_key_exists('id', $message) && $message['id'] !== null;
    $id = $hasId ? $message['id'] : null;
    $params = isset($message['params']) && is_array($message['params']) ? $message['params'] : [];

    if (!$hasId) {
        // Notifications (including notifications/initialized) never get a body.
        http_response_code(202);
        return;
    }

    switch ($methodName) {
        case 'initialize':
            $requested = isset($params['protocolVersion']) && is_string($params['protocolVersion']) ? $params['protocolVersion'] : '';
            $protocol = in_array($requested, MCP_SUPPORTED_PROTOCOLS, true) ? $requested : MCP_SUPPORTED_PROTOCOLS[0];
            $session = bin2hex(random_bytes(16));
            $ip = mcp_client_ip();
            $clientInfo = isset($params['clientInfo']) && is_array($params['clientInfo']) ? $params['clientInfo'] : [];
            mcp_log([
                'method' => 'initialize',
                'ip' => $ip === '' ? '' : mcp_log_ip($ip),
                'session' => substr($session, 0, 8),
                'ua' => substr((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 0, 120),
                'client_name' => is_string($clientInfo['name'] ?? null) ? substr($clientInfo['name'], 0, 120) : '',
                'client_version' => is_string($clientInfo['version'] ?? null) ? substr($clientInfo['version'], 0, 120) : '',
                'protocol_version' => $protocol,
                'status' => 'ok',
            ]);
            mcp_json_response(200, [
                'jsonrpc' => '2.0',
                'id' => $id,
                'result' => [
                    'protocolVersion' => $protocol,
                    'capabilities' => ['tools' => ['listChanged' => false]],
                    'serverInfo' => ['name' => MCP_SERVER_NAME, 'title' => 'CommodityScope', 'version' => MCP_SERVER_VERSION],
                    'instructions' => MCP_INSTRUCTIONS,
                ],
            ], ['Mcp-Session-Id: ' . $session]);

        case 'ping':
            mcp_json_response(200, ['jsonrpc' => '2.0', 'id' => $id, 'result' => new stdClass()]);

        case 'tools/list':
            try {
                $tools = mcp_tools();
            } catch (McpError $error) {
                mcp_rpc_error($id, -32603, 'Data unavailable', 503);
            }
            mcp_json_response(200, ['jsonrpc' => '2.0', 'id' => $id, 'result' => ['tools' => $tools]]);

        case 'tools/call':
            $name = $params['name'] ?? null;
            if (!is_string($name) || $name === '') {
                mcp_rpc_error($id, -32602, 'Invalid params: tools/call needs a tool name', 200);
            }
            $ip = mcp_client_ip();
            $session = mcp_session_id();
            $limit = max(1, (int) (getenv('CS_MCP_RATE_LIMIT') ?: MCP_RATE_LIMIT));
            $window = max(1, (int) (getenv('CS_MCP_RATE_WINDOW') ?: MCP_RATE_WINDOW));
            $ipRate = mcp_rate_take('ip', $ip, $limit, $window);
            $sessionRate = $session !== ''
                ? mcp_rate_take('session', $session, $limit, $window)
                : ['count' => 0, 'reset' => time() + $window];
            $used = max($ipRate['count'], $sessionRate['count']);
            $reset = max($ipRate['reset'], $sessionRate['reset']);
            $rateHeaders = [
                'X-RateLimit-Limit: ' . $limit,
                'X-RateLimit-Remaining: ' . max(0, $limit - $used),
                'X-RateLimit-Reset: ' . $reset,
            ];
            if ($used > $limit) {
                header('Retry-After: ' . max(1, $reset - time()));
                mcp_rpc_error($id, -32029, 'Rate limit reached: ' . $limit . ' tool calls per hour. Try again later.', 429);
            }

            $started = microtime(true);
            $arguments = $params['arguments'] ?? [];
            try {
                $payload = mcp_run_tool($name, $arguments);
                $text = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PRETTY_PRINT);
                if ($text === false) {
                    throw new McpError('internal', 'Encoding failed.');
                }
                if (strlen($text) > MCP_MAX_RESPONSE_BYTES) {
                    throw new McpError('response_too_large', 'Answer is ' . strlen($text) . ' bytes, above the ' . MCP_MAX_RESPONSE_BYTES . ' byte limit. Narrow the query.');
                }
                $result = ['content' => [['type' => 'text', 'text' => $text]], 'structuredContent' => $payload];
                $status = 'ok';
            } catch (McpError $error) {
                $result = [
                    'content' => [['type' => 'text', 'text' => json_encode(
                        ['error' => ['code' => $error->codeName, 'message' => $error->getMessage()]],
                        JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES
                    )]],
                    'isError' => true,
                ];
                $status = $error->codeName;
            }

            mcp_log([
                'method' => 'tools/call',
                'ip' => $ip === '' ? '' : mcp_log_ip($ip),
                'session' => $session === '' ? '' : substr($session, 0, 8),
                'ua' => substr((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 0, 120),
                'tool' => $name,
                'target' => substr((string) ($arguments['slug'] ?? $arguments['query'] ?? $arguments['sector'] ?? ''), 0, 160),
                'status' => $status,
                'ms' => (int) round((microtime(true) - $started) * 1000),
            ]);

            mcp_json_response(200, ['jsonrpc' => '2.0', 'id' => $id, 'result' => $result], $rateHeaders);

        default:
            mcp_rpc_error($id, -32601, 'Method not found: ' . $methodName, 200);
    }
}

try {
    mcp_main();
} catch (Throwable $error) {
    error_log('mcp: ' . $error->getMessage());
    if (!headers_sent()) {
        http_response_code(500);
        header('Content-Type: text/plain; charset=utf-8');
        echo 'Internal error';
    }
}
