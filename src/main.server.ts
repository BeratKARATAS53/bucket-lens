import { BootstrapContext, bootstrapApplication } from '@angular/platform-browser';
import { ApplicationRef, mergeApplicationConfig } from '@angular/core';
import { provideServerRendering, withRoutes } from '@angular/ssr';
import { appConfig } from './app/app.config';
import { serverRoutes } from './app/app.routes.server';
import { Shell } from './app/shell';

const serverConfig = mergeApplicationConfig(appConfig, {
	providers: [provideServerRendering(withRoutes(serverRoutes))],
});

const bootstrap = (context: BootstrapContext): Promise<ApplicationRef> =>
	bootstrapApplication(Shell, serverConfig, context);

export default bootstrap;
