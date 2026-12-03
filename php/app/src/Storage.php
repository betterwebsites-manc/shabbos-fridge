<?php
declare(strict_types=1);

/** Small JSON file store with atomic writes and an append-only log. */
final class Storage
{
    public function __construct(private string $dir) {}

    public function path(string $name): string
    {
        return $this->dir . '/' . $name;
    }

    public function read(string $name, array $default = []): array
    {
        $f = $this->path($name);
        if (!is_file($f)) {
            return $default;
        }
        $fh = fopen($f, 'r');
        if (!$fh) {
            return $default;
        }
        flock($fh, LOCK_SH);
        $raw = stream_get_contents($fh);
        flock($fh, LOCK_UN);
        fclose($fh);
        $d = json_decode((string) $raw, true);
        return is_array($d) ? $d : $default;
    }

    /** Write via temp file + rename so a crash never leaves a half-written file. */
    public function write(string $name, array $data): void
    {
        $f = $this->path($name);
        $tmp = $f . '.tmp.' . getmypid() . '.' . bin2hex(random_bytes(4));
        $json = json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if (file_put_contents($tmp, $json, LOCK_EX) === false) {
            throw new RuntimeException("Cannot write $tmp");
        }
        @chmod($tmp, 0600);
        if (!rename($tmp, $f)) {
            @unlink($tmp);
            throw new RuntimeException("Cannot replace $f");
        }
    }

    /** Read-modify-write under an exclusive lock. */
    public function update(string $name, callable $fn, array $default = []): array
    {
        $lock = fopen($this->path($name . '.lock'), 'c');
        flock($lock, LOCK_EX);
        try {
            $data = $fn($this->read($name, $default));
            $this->write($name, $data);
            return $data;
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    public function log(string $level, string $msg): void
    {
        $line = sprintf("%s [%s] %s\n", (new DateTimeImmutable('now', new DateTimeZone(TZ)))->format('Y-m-d H:i:s'), strtoupper($level), $msg);
        file_put_contents($this->path('automation.log'), $line, FILE_APPEND | LOCK_EX);
        if (PHP_SAPI === 'cli' && getenv('SHABBOS_VERBOSE')) {
            echo $line;
        }
    }

    /** Last N log lines, optionally only warnings/errors. */
    public function tail(int $n = 50, bool $problemsOnly = false): array
    {
        $f = $this->path('automation.log');
        if (!is_file($f)) {
            return [];
        }
        $lines = file($f, FILE_IGNORE_NEW_LINES) ?: [];
        if ($problemsOnly) {
            $lines = array_values(array_filter($lines, fn($l) => str_contains($l, '[ERROR]') || str_contains($l, '[WARN]')));
        }
        return array_slice($lines, -$n);
    }

    /** Keep the log from growing forever. */
    public function rotateLog(int $maxBytes = 2_000_000): void
    {
        $f = $this->path('automation.log');
        if (is_file($f) && filesize($f) > $maxBytes) {
            @rename($f, $f . '.1');
        }
    }
}
