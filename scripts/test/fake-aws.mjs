/** A pretend AWS CLI for deploy-aws.test.mjs. State and faults are in the JSON file FAKE_AWS_STATE. */
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.env.FAKE_AWS_STATE;
const state = JSON.parse(readFileSync(file, 'utf8'));
const [, , service, command, ...rest] = process.argv;
const opt = (name) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : undefined);
const many = (name) => { const i = rest.indexOf(`--${name}`) + 1; const out = []; for (let k = i; k < rest.length && !rest[k].startsWith('--'); k++) out.push(rest[k]); return out; };
state.log.push([service, command, opt('service') ?? opt('task-definition') ?? opt('key') ?? ''].join(' ').trim());
let answer = {};
switch (`${service} ${command}`) {
  case 'ecs describe-services':
    // Each look moves a rollout on by one step.
    answer = { services: many('services').map((name) => {
      const s = state.services[name];
      // The first look after an update still sees the old state.
      if (state.faults.stale && s.next && !s.shown) {
        s.shown = true;
        return { serviceName: name, taskDefinition: s.running, deployments: [{ status: 'PRIMARY', taskDefinition: s.running, rolloutState: s.rollout }] };
      }
      if (s.next) {
        if (state.faults.unhealthy === name && s.next.endsWith(':2') && s.looks++ > 0) Object.assign(s, { rollout: 'COMPLETED', next: null, reason: 'rolled back' }); // the circuit breaker keeps the old version
        else if (state.faults.unhealthy !== name && ++s.looks >= 2) Object.assign(s, { running: s.next, next: null, rollout: 'COMPLETED' });
        else if (state.faults.unhealthy === name && !s.next.endsWith(':2') && ++s.looks >= 2) Object.assign(s, { running: s.next, next: null, rollout: 'COMPLETED' });
      }
      return { serviceName: name, taskDefinition: s.next ?? s.running, deployments: s.next ? [{ status: 'PRIMARY', taskDefinition: s.next, rolloutState: 'IN_PROGRESS' }, { status: 'ACTIVE', taskDefinition: s.running, rolloutState: 'COMPLETED' }] : [{ status: 'PRIMARY', taskDefinition: s.running, rolloutState: s.rollout, rolloutStateReason: s.reason }] };
    }), failures: [] };
    break;
  case 'ecs describe-task-definition':
    answer = { taskDefinition: { taskDefinitionArn: `arn:td/${opt('task-definition')}:1`, revision: 1, status: 'ACTIVE', registeredBy: 'someone', family: opt('task-definition'), cpu: '256', memory: '512', networkMode: 'awsvpc', taskRoleArn: 'arn:role/x', containerDefinitions: [{ name: 'c', image: '123.dkr.ecr.us-east-1.amazonaws.com/cie-test/x:aaaaaaa', environment: [{ name: 'A', value: '1' }] }] } };
    break;
  case 'ecs register-task-definition': {
    const input = JSON.parse(opt('cli-input-json'));
    for (const k of ['taskDefinitionArn', 'revision', 'status', 'registeredBy']) if (k in input) { process.stderr.write(`Unknown parameter in input: "${k}"`); process.exit(252); }
    state.registered.push(input);
    answer = { taskDefinition: { taskDefinitionArn: `arn:td/${input.family}:2` } };
    break;
  }
  case 'ecs update-service':
    Object.assign(state.services[opt('service')], { next: opt('task-definition'), looks: 0 });
    break;
  case 'ecs run-task':
    answer = state.faults.noCapacity ? { tasks: [], failures: [{ reason: 'RESOURCE:CPU' }] } : { tasks: [{ taskArn: 'arn:task/cie-test/abc123' }], failures: [] };
    break;
  case 'ecs describe-tasks':
    answer = { tasks: [{ lastStatus: 'STOPPED', stoppedReason: 'Essential container in task exited', containers: [{ exitCode: state.faults.migration ? 1 : 0 }] }] };
    break;
  case 'logs get-log-events':
    answer = { events: [{ message: state.faults.migration ? 'P3009 failed migrations' : 'No pending migrations' }] };
    break;
  case 's3api put-object':
    state.bucket[opt('key')] = { body: readFileSync(opt('body'), 'utf8'), type: opt('content-type'), cache: opt('cache-control') };
    break;
  case 'cloudfront create-invalidation':
    break;
  default:
    process.stderr.write(`not expected: ${service} ${command}`);
    process.exit(2);
}
writeFileSync(file, JSON.stringify(state));
process.stdout.write(JSON.stringify(answer));
