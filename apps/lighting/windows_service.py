import logging
import os
from collections.abc import Callable
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import ClassVar

import servicemanager
import uvicorn
import win32service
import win32serviceutil


class LightingService(win32serviceutil.ServiceFramework):
    _svc_name_ = "HomeLighting"
    _svc_display_name_ = "Home Lighting"
    # dispatch() fills these before Windows creates the service.
    create_app: ClassVar[Callable]
    port: ClassVar[int]

    def __init__(self, args):
        super().__init__(args)
        self.server = None
        self.stopping = False

    def SvcStop(self):
        self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING)
        self.stopping = True
        if self.server:
            self.server.should_exit = True

    def SvcDoRun(self):
        path = Path(os.environ["ProgramData"]) / "HomeLighting"
        path.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(path / "service.log", maxBytes=1024 * 1024, backupCount=2, encoding="utf-8")
        try:
            logging.basicConfig(level=logging.INFO, handlers=[handler], force=True)
            self.server = uvicorn.Server(
                uvicorn.Config(
                    type(self).create_app(self.port, path / "lighting.sqlite3"),
                    host="127.0.0.1",
                    port=self.port,
                    proxy_headers=False,
                    access_log=False,
                    timeout_graceful_shutdown=5,
                    log_config=None,
                    ws_max_size=2048,
                )
            )
            self.server.should_exit = self.stopping
            self.server.run()
        finally:
            logging.getLogger().removeHandler(handler)
            handler.close()


def dispatch(create_app, port):
    LightingService.create_app = staticmethod(create_app)
    LightingService.port = port
    servicemanager.Initialize()
    servicemanager.PrepareToHostSingle(LightingService)
    servicemanager.StartServiceCtrlDispatcher()
