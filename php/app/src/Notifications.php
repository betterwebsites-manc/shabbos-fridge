<?php
declare(strict_types=1);

/** Email alerts via SMTP (STARTTLS/SSL + AUTH LOGIN) or PHP mail() as a fallback. */
class Notifications
{
    public function __construct(private array $cfg, private Storage $store) {}

    public function send(string $subject, string $body, bool $urgent = false): bool
    {
        $to = $this->cfg['to'];
        $from = $this->cfg['from'];
        $body .= "\n\n--\nShabbos fridge automation\n" . ($this->cfg['dashboard_url'] ?? '');
        try {
            $ok = !empty($this->cfg['smtp']['host'])
                ? $this->smtp($to, $from, $subject, $body, $urgent)
                : $this->phpMail($to, $from, $subject, $body, $urgent);
        } catch (Throwable $e) {
            $this->store->log('error', 'Email failed: ' . $e->getMessage());
            return false;
        }
        $this->store->log($ok ? 'info' : 'error', ($ok ? 'Email sent: ' : 'Email failed: ') . $subject);
        return $ok;
    }

    /** Send at most once per $key (e.g. per period) – stops alert storms. */
    public function sendOnce(string $key, string $subject, string $body, bool $urgent = false): void
    {
        $sent = $this->store->read('state.json')['emails_sent'] ?? [];
        if (isset($sent[$key])) {
            return;
        }
        if ($this->send($subject, $body, $urgent)) {
            $this->store->update('state.json', function ($s) use ($key) {
                $s['emails_sent'][$key] = time();
                // forget keys older than 60 days
                $s['emails_sent'] = array_filter($s['emails_sent'], fn($t) => $t > time() - 60 * 86400);
                return $s;
            });
        }
    }

    private function headers(string $from, bool $urgent): array
    {
        $h = [
            'From: ' . $from,
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=UTF-8',
            'Content-Transfer-Encoding: 8bit',
        ];
        if ($urgent) {
            $h[] = 'X-Priority: 1';
            $h[] = 'Importance: High';
        }
        return $h;
    }

    private function phpMail(string $to, string $from, string $subject, string $body, bool $urgent): bool
    {
        $addr = preg_replace('/.*<([^>]+)>.*/', '$1', $from);
        return mail($to, $this->encodeSubject($subject), $body, implode("\r\n", $this->headers($from, $urgent)), '-f' . $addr);
    }

    private function encodeSubject(string $s): string
    {
        return preg_match('/[^\x20-\x7e]/', $s) ? '=?UTF-8?B?' . base64_encode($s) . '?=' : $s;
    }

    private function smtp(string $to, string $from, string $subject, string $body, bool $urgent): bool
    {
        $c = $this->cfg['smtp'];
        $secure = $c['secure'] ?? 'tls'; // tls | ssl | none
        $host = ($secure === 'ssl' ? 'ssl://' : '') . $c['host'];
        $fp = @stream_socket_client($host . ':' . $c['port'], $errno, $errstr, 15);
        if (!$fp) {
            throw new RuntimeException("SMTP connect failed: $errstr");
        }
        stream_set_timeout($fp, 15);
        $read = function () use ($fp) {
            $data = '';
            while (($line = fgets($fp, 515)) !== false) {
                $data .= $line;
                if (isset($line[3]) && $line[3] === ' ') {
                    break;
                }
            }
            return $data;
        };
        $cmd = function (string $c, array $expect) use ($fp, $read) {
            if ($c !== '') {
                fwrite($fp, $c . "\r\n");
            }
            $resp = $read();
            if (!in_array((int) substr($resp, 0, 3), $expect, true)) {
                throw new RuntimeException('SMTP error after "' . preg_replace('/^(AUTH|[A-Za-z0-9+\/=]{12,}).*/', '$1 ***', $c) . '": ' . trim($resp));
            }
            return $resp;
        };
        $cmd('', [220]);
        $ehlo = 'EHLO ' . (gethostname() ?: 'localhost');
        $cmd($ehlo, [250]);
        if ($secure === 'tls') {
            $cmd('STARTTLS', [220]);
            if (!stream_socket_enable_crypto($fp, true, STREAM_CRYPTO_METHOD_TLSv1_2_CLIENT | STREAM_CRYPTO_METHOD_TLSv1_3_CLIENT)) {
                throw new RuntimeException('STARTTLS failed');
            }
            $cmd($ehlo, [250]);
        }
        if (!empty($c['user'])) {
            $cmd('AUTH LOGIN', [334]);
            $cmd(base64_encode($c['user']), [334]);
            $cmd(base64_encode($c['pass']), [235]);
        }
        $fromAddr = preg_replace('/.*<([^>]+)>.*/', '$1', $from);
        $cmd("MAIL FROM:<$fromAddr>", [250]);
        foreach (array_map('trim', explode(',', $to)) as $rcpt) {
            $cmd("RCPT TO:<$rcpt>", [250, 251]);
        }
        $cmd('DATA', [354]);
        $msg = implode("\r\n", array_merge($this->headers($from, $urgent), [
            'To: ' . $to,
            'Subject: ' . $this->encodeSubject($subject),
            'Date: ' . date(DATE_RFC2822),
            'Message-ID: <' . bin2hex(random_bytes(12)) . '@' . substr(strrchr($fromAddr, '@'), 1) . '>',
        ])) . "\r\n\r\n" . preg_replace('/^\./m', '..', str_replace(["\r\n", "\n"], "\r\n", $body));
        $cmd($msg . "\r\n.", [250]);
        $cmd('QUIT', [221, 250]);
        fclose($fp);
        return true;
    }
}
