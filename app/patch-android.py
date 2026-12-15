"""Small adjustments to the generated Android project: app name in English and Japanese,
notification text for the background location service."""
import os, re
res = 'android/app/src/main/res'
p = os.path.join(res, 'values', 'strings.xml')
s = open(p, encoding='utf-8').read()
s = re.sub(r'<string name="app_name">.*?</string>', '<string name="app_name">Restriction Navi</string>', s)
s = re.sub(r'<string name="title_activity_main">.*?</string>', '<string name="title_activity_main">Restriction Navi</string>', s)
extra = '    <string name="capacitor_background_geolocation_notification_channel_name">Restriction watch</string>\n'
if 'capacitor_background_geolocation_notification_channel_name' not in s:
    s = s.replace('</resources>', extra + '</resources>')
open(p, 'w', encoding='utf-8').write(s)
os.makedirs(os.path.join(res, 'values-ja'), exist_ok=True)
open(os.path.join(res, 'values-ja', 'strings.xml'), 'w', encoding='utf-8').write(
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
    '    <string name="app_name">規制回避ナビ</string>\n'
    '    <string name="title_activity_main">規制回避ナビ</string>\n'
    '    <string name="capacitor_background_geolocation_notification_channel_name">規制の見張り</string>\n'
    '</resources>\n')
# Version number = build number, so each new build installs over the previous one
build = int(os.environ.get('BUILD_NUMBER') or 1)
g = 'android/app/build.gradle'
gs = open(g, encoding='utf-8').read()
gs = re.sub(r'versionCode \d+', f'versionCode {build}', gs)
gs = re.sub(r'versionName "[^"]*"', f'versionName "1.{build}"', gs)
open(g, 'w', encoding='utf-8').write(gs)
print('android patched, build', build)
