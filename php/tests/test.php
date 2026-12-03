<?php
declare(strict_types=1);
define('TZ','Europe/London'); date_default_timezone_set(TZ);
$src=__DIR__.'/../app/src';
foreach (['Http','Storage','OAuth','HomeConnect','JewishCalendar','Notifications','Scheduler'] as $c) require "$src/$c.php";
$tz=new DateTimeZone(TZ);
$fail=0; function ok($c,$m){global $fail; echo ($c?"PASS ":"FAIL ")."$m\n"; if(!$c)$fail++;}

// --- period merging
$c=fn($d)=>['category'=>'candles','date'=>$d,'title'=>'Candle lighting'];
$hv=fn($d)=>['category'=>'havdalah','date'=>$d,'title'=>'Havdalah'];
$hol=fn($d,$t)=>['category'=>'holiday','date'=>$d,'title'=>$t,'yomtov'=>true];
$items=[
 $hv('2026-11-28T17:02:00+00:00'), // orphan havdalah at range start
 $c('2026-12-04T15:37:00+00:00'), $hv('2026-12-05T16:58:00+00:00'),          // plain Shabbos (winter)
 // Shavuot-style: YT Wed night–Fri, then Shabbos (3 days), BST
 $c('2027-06-09T21:15:00+01:00'), $hol('2027-06-10','Shavuot I'),
 $c('2027-06-10T22:50:00+01:00'), $hol('2027-06-11','Shavuot II'),
 $c('2027-06-11T21:16:00+01:00'), $hv('2027-06-12T22:52:00+01:00'),
 // Shabbos then YT Sun–Mon
 $c('2027-09-24T18:50:00+01:00'), $c('2027-09-25T19:55:00+01:00'), $hol('2027-09-26','Sukkot I'),
 $c('2027-09-26T19:52:00+01:00'), $hol('2027-09-27','Sukkot II'), $hv('2027-09-27T19:50:00+01:00'),
 // Clock change inside a period: Sat 30 Oct 2027 -> clocks go back Sun 31 Oct
 $c('2027-10-29T17:30:00+01:00'), $hv('2027-10-30T18:35:00+01:00'),
 // final candles with no havdalah (range end)
 $c('2027-12-24T15:40:00+00:00'),
];
$p=JewishCalendar::buildPeriods($items,$tz);
ok(count($p)===5,'5 periods built (orphan havdalah ignored), got '.count($p));
ok($p[0]['start']==='2026-12-04T15:37:00+00:00' && $p[0]['end']==='2026-12-05T16:58:00+00:00','plain Shabbos');
ok($p[1]['start']==='2027-06-09T21:15:00+01:00' && $p[1]['end']==='2027-06-12T22:52:00+01:00','YT + Shabbos merged into one 3-day period');
ok(str_contains($p[1]['label'],'Shavuot I') && str_contains($p[1]['label'],'Shabbos'),'label: '.$p[1]['label']);
ok($p[2]['start']==='2027-09-24T18:50:00+01:00' && $p[2]['end']==='2027-09-27T19:50:00+01:00','Shabbos + YT merged');
ok($p[4]['complete']===false && $p[4]['end']===null,'open period at range end has no end');
$h=(strtotime($p[1]['end'])-strtotime($p[1]['start']))/3600; ok(abs($h-73.6167)<0.01,"3-day period length {$h}h");
ok(JewishCalendar::validate($p,30)===null,'validate ok on good data');
ok(JewishCalendar::validate([],410)!==null,'validate rejects empty');

// --- scheduler simulation with fake API
class FakeHC extends HomeConnect {
  public bool $on=false; public bool $offline=false; public bool $ignore=false; public array $calls=[];
  public function __construct(){}
  public function getSabbath(string $haId): bool { $this->calls[]='get'; if($this->offline) throw new ApiException('offline',409,'SDK.Error.HomeApplianceOffline'); return $this->on; }
  public function setAndVerify(string $haId,bool $on,int $tries=4,int $delay=3): bool { $this->calls[]='set:'.($on?1:0); if($this->offline) throw new ApiException('offline',409,'SDK.Error.HomeApplianceOffline'); if(!$this->ignore) $this->on=$on; return $this->on===$on; }
  public function appliance(string $haId): array { return ['connected'=>!$this->offline]; }
  public function findFridge(string $e=''): ?array { return ['haId'=>'X']; }
}
class FakeMail extends Notifications { public array $sent=[]; public function __construct(private Storage $s){}
  public function send(string $subject,string $body,bool $urgent=false): bool { $this->sent[]=$subject; return true; }
  public function sendOnce(string $key,string $subject,string $body,bool $urgent=false): void { $st=$this->s->read('state.json'); if(isset($st['emails_sent'][$key]))return; $this->sent[]=$subject; $this->s->update('state.json',function($x)use($key){$x['emails_sent'][$key]=time();return $x;}); } }
class FakeCal extends JewishCalendar { public function __construct(private array $ps){} public function periods(): array {return $this->ps;} public function refreshIfNeeded(bool $f=false): array {return ['ok'=>true];} }
class FakeOAuth extends OAuth { public function __construct(){} public function accessToken(bool $f=false): string {return 't';} }

function mk(array $periods): array {
  $dir=sys_get_temp_dir().'/sch'.bin2hex(random_bytes(4)); mkdir($dir);
  $st=new Storage($dir); $hc=new FakeHC(); $m=new FakeMail($st);
  $st->write('calendar.json',['periods'=>$periods,'range_end'=>'2099-01-01']);
  $st->write('state.json',['haId'=>'X','last_daily'=>'2099-01-01']);
  $s=new Scheduler($st,new FakeOAuth(),$hc,new FakeCal($periods),$m,['defaults'=>[]]);
  return [$s,$hc,$m,$st];
}
$per=[['id'=>'2026-12-04T15:37','start'=>'2026-12-04T15:37:00+00:00','end'=>'2026-12-05T16:58:00+00:00','label'=>'Shabbos','complete'=>true]];
$t=fn($s)=>new DateTimeImmutable($s,$tz);

[$s,$hc,$m,$st]=mk($per);
$s->tick($t('2026-12-04 14:00')); ok(!$hc->on && !in_array('set:1',$hc->calls),'nothing before activation window');
$s->tick($t('2026-12-04 15:07')); ok($hc->on,'activated at 15:07 (30 min before 15:37)');
$n=count($hc->calls); $s->tick($t('2026-12-04 15:08')); ok(!in_array('set:1',array_slice($hc->calls,$n)),'idempotent – no repeat command');
$s->tick($t('2026-12-05 17:00')); ok($hc->on,'still on before Havdalah+15');
$s->tick($t('2026-12-05 17:13')); ok(!$hc->on,'deactivated at 17:13 (Havdalah 16:58 + 15)');
ok($m->sent===[],'no emails on success path');

// offline fridge -> urgent email promptly, no command after candle lighting
[$s,$hc,$m,$st]=mk($per); $hc->offline=true;
$s->tick($t('2026-12-04 15:07'));
ok(count(array_filter($m->sent,fn($x)=>str_contains($x,'URGENT')))===1,'urgent email on first failure when offline');
$hc->offline=false; $hc->calls=[];
$s->tick($t('2026-12-04 16:00'));
ok(!in_array('set:1',$hc->calls),'no activation command after candle lighting');
ok(!$hc->on,'stays off during Shabbos (no unplanned activation)');

// server restart mid-Shabbos after activation: no commands
[$s,$hc,$m,$st]=mk($per); $s->tick($t('2026-12-04 15:07')); $hc->calls=[];
$s->tick($t('2026-12-05 10:00')); ok(!array_filter($hc->calls,fn($c)=>str_starts_with($c,'set')),'restart mid-Shabbos sends no commands');

// manual on beforehand -> recognised, no set
[$s,$hc,$m,$st]=mk($per); $hc->on=true; $s->tick($t('2026-12-04 15:10')); ok(!in_array('set:1',$hc->calls),'already on -> verified without command');

// open-ended period never deactivates
$open=[['id'=>'2027-12-24T15:40','start'=>'2027-12-24T15:40:00+00:00','end'=>null,'label'=>'Shabbos','complete'=>false]];
[$s,$hc,$m,$st]=mk($open); $s->tick($t('2027-12-24 15:15')); ok($hc->on,'open period activates');
$s->tick($t('2027-12-26 12:00')); ok($hc->on,'open period (no Havdalah data) never auto-deactivates');

// long period warning
$long=[['id'=>'2027-06-09T21:15','start'=>'2027-06-09T21:15:00+01:00','end'=>'2027-06-12T22:52:00+01:00','label'=>'Shavuot','complete'=>true]];
[$s,$hc,$m,$st]=mk($long); $st->write('settings.json',['max_sabbath_hours'=>72]+Scheduler::DEFAULT_SETTINGS);
$s->tick($t('2027-06-07 12:00')); ok(count(array_filter($m->sent,fn($x)=>str_contains($x,'longer')))===1,'warns when period exceeds fridge limit (72h)');
[$s,$hc,$m,$st]=mk($long); $s->tick($t('2027-06-07 12:00')); ok($m->sent===[],'no warning at 90h');

// disabled -> nothing
[$s,$hc,$m,$st]=mk($per); $st->write('settings.json',['enabled'=>false]+Scheduler::DEFAULT_SETTINGS); $s->tick($t('2026-12-04 15:10')); ok(!$hc->on,'disabled does nothing');

echo $fail? "\n$fail FAILED\n" : "\nALL PASSED\n";
