"""Single-invocation scanner for Windows Task Scheduler and manual control."""

import sqlite3
import time

from .vault import ServiceError, require, state_read, state_write


def control(service, action, interval_minutes=None):
    require(service.project is None,'ACCESS_DENIED','周期扫描仅可由本地管理员控制')
    require(interval_minutes is None or (action=='resume' and 1<=interval_minutes<=1440),
            'INVALID_ARGUMENT','仅 resume 接受 1 至 1440 分钟的间隔')
    path=service.vault.root/'schedule.json'
    try:
        with service.vault.lock():
            return _control(service,path,action,interval_minutes)
    except ServiceError as exc:
        if exc.code=='BUSY' and action=='tick':
            return {'outcome':'busy'}
        raise


def _control(service,path,action,interval_minutes):
    defaults=dict(paused=True,interval_minutes=5,consecutive_failures=0,in_progress=False,
                  next_due_epoch=0,last_outcome=None,last_finished_epoch=None)
    state=state_read(path,'周期扫描状态') if path.exists() or path.is_symlink() else defaults
    require(isinstance(state,dict) and state.keys()==defaults.keys() and type(state['paused']) is bool
            and type(state['in_progress']) is bool and type(state['consecutive_failures']) is int
            and 0<=state['consecutive_failures']<=2 and type(state['interval_minutes']) is int
            and 1<=state['interval_minutes']<=1440 and type(state['next_due_epoch']) is int,
            'STATE_INVALID','周期扫描状态格式异常')
    if state['in_progress']:
        # The vault lock is ours, so the previous invocation ended without publishing a receipt.
        state.update(in_progress=False,last_outcome='interrupted',last_finished_epoch=int(time.time()),
                     consecutive_failures=min(2,state['consecutive_failures']+1),next_due_epoch=0)
        state_write(path,state)
    if action in ('pause','resume'):
        state['paused']=action=='pause'
        if action=='resume':
            state.update(consecutive_failures=0,next_due_epoch=0,
                         interval_minutes=interval_minutes or state['interval_minutes'])
        state_write(path,state)
    if action in ('status','pause','resume'):
        return _result(state,action)
    if state['consecutive_failures']>=2:
        return _result(state,'circuit_open')
    if action=='tick' and state['paused']:
        return _result(state,'paused')
    if action=='tick' and time.time()<state['next_due_epoch']:
        return _result(state,'not_due')

    state['in_progress']=True
    state_write(path,state)
    start=time.perf_counter()
    metrics=False
    scan=None
    error=None
    try:
        access,metrics=service._access()
        scan=service._scan(access,{},periodic=True)
        if scan['failed']:
            error='SOURCE_UNAVAILABLE'
    except ServiceError as exc:
        error=exc.code
    except sqlite3.Error:
        error='DATABASE_ERROR'
    except OSError:
        error='IO_ERROR'
    finished=int(time.time())
    outcome='failed' if error else 'ok'
    failures=state['consecutive_failures']+1 if error else 0
    state.update(in_progress=False,last_outcome=outcome,last_finished_epoch=finished,
                 next_due_epoch=finished+60*state['interval_minutes'],consecutive_failures=failures)
    state_write(path,state)
    if metrics:
        service._metric('periodic_scan',start,scan=scan,failed=bool(error))
    return _result(state,outcome,error=error,scan=scan)


def _result(state,outcome,**extra):
    return dict(state,outcome=outcome,circuit_open=state['consecutive_failures']>=2,**extra)
