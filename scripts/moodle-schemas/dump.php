<?php
// Dumps every external (web service) function of a Moodle installation as JSON Schema.
// Run inside a Moodle 4.5 container (see generate.sh):  php dump.php > functions.json
// Output: { release, version, functions: { <name>: { description, type, ajax, loginrequired, readonlysession,
//           capabilities, mobile, params: <JSON Schema>, returns: <JSON Schema|null> } } }

define('CLI_SCRIPT', true);
require('/var/www/html/config.php');

use core_external\external_api;
use core_external\external_description;
use core_external\external_multiple_structure;
use core_external\external_single_structure;
use core_external\external_value;

/** Moodle PARAM_* cleaning type to a JSON Schema type. */
function json_type(string $param): string {
    switch ($param) {
        case PARAM_INT: return 'integer';
        case PARAM_FLOAT: case PARAM_LOCALISEDFLOAT: return 'number';
        case PARAM_BOOL: return 'boolean';
        default: return 'string';
    }
}

function to_schema(?external_description $d): ?array {
    if ($d === null) {
        return null;
    }
    $s = [];
    if ($d->desc !== null && $d->desc !== '') {
        $s['description'] = $d->desc;
    }
    if ($d instanceof external_value) {
        $s['type'] = $d->allownull ? [json_type($d->type), 'null'] : json_type($d->type);
        $s['x-moodle-param'] = $d->type;
        if ($d->required == VALUE_DEFAULT) {
            // Some definitions default to time() (e.g. calendar event timestart): record that, not a timestamp.
            if (is_int($d->default) && abs($d->default - time()) < DAYSECS) {
                $s['x-default'] = 'now';
            } else {
                $s['default'] = $d->default;
            }
        }
    } else if ($d instanceof external_single_structure) {
        $s['type'] = 'object';
        $s['properties'] = new stdClass();
        $required = [];
        foreach ($d->keys as $key => $child) {
            $s['properties']->$key = to_schema($child);
            if ($child->required == VALUE_REQUIRED) {
                $required[] = $key;
            }
        }
        if ($required) {
            $s['required'] = $required;
        }
        $s['additionalProperties'] = false;
    } else if ($d instanceof external_multiple_structure) {
        $s['type'] = 'array';
        $s['items'] = to_schema($d->content);
    } else {
        $s['x-unknown'] = get_class($d);
    }
    if (!($d instanceof external_value) && $d->required == VALUE_DEFAULT) {
        $s['default'] = $d->default;
    }
    return $s;
}

global $DB;
$mobile = $DB->get_records_sql(
    "SELECT f.functionname FROM {external_services_functions} f
       JOIN {external_services} s ON s.id = f.externalserviceid
      WHERE s.shortname = ?", [MOODLE_OFFICIAL_MOBILE_SERVICE]);

$out = ['release' => $CFG->release, 'version' => $CFG->version, 'functions' => new stdClass()];
$errors = [];
foreach ($DB->get_records('external_functions', null, 'name') as $f) {
    try {
        $info = external_api::external_function_info($f->name);
        $out['functions']->{$f->name} = [
            'description' => $info->description ?? '',
            'type' => $info->type ?? null,
            'ajax' => !empty($info->allowed_from_ajax),
            'loginrequired' => !empty($info->loginrequired),
            'readonlysession' => !empty($info->readonlysession),
            'capabilities' => $info->capabilities ?? '',
            'mobile' => isset($mobile[$f->name]),
            'params' => to_schema($info->parameters_desc),
            'returns' => to_schema($info->returns_desc),
        ];
    } catch (Throwable $e) {
        $errors[$f->name] = $e->getMessage();
    }
}
$out['errors'] = (object) $errors;
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION), "\n";
