import { Body, Controller, Delete, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { Roles, UserRole } from '../auth/roles.decorator';
import { PlcService } from './plc.service';

const VIEW: UserRole[] = ['ADMIN', 'PRODUCTION_MANAGER', 'SUPERVISOR', 'QUALITY_ENGINEER'];

@Controller('plc')
@UseGuards(AuthGuard)
export class PlcController {
  constructor(private plc: PlcService) {}

  @Roles(...VIEW) @Get('protocols') protocols() { return this.plc.protocols(); }
  @Roles(...VIEW) @Get('live') live() { return this.plc.live(); }
  /** Operators need the live readings of the machine they are working on (read-only, active plant only). */
  @Roles(...VIEW, 'OPERATOR') @Get('machines/:machineId/live') machineLive(@Param('machineId') machineId: string) { return this.plc.liveForMachine(machineId); }
  @Roles(...VIEW) @Get('audit') audit(@Query('limit') limit?: string) { return this.plc.auditLog(limit ? parseInt(limit, 10) : 50); }

  @Roles(...VIEW) @Get('connections') list() { return this.plc.listConnections(); }
  @Roles('ADMIN') @Post('connections') create(@Body() body: any) { return this.plc.createConnection(body); }
  @Roles('ADMIN') @Put('connections/:id') update(@Param('id') id: string, @Body() body: any) { return this.plc.updateConnection(id, body); }
  @Roles('ADMIN') @Delete('connections/:id') remove(@Param('id') id: string) { return this.plc.deleteConnection(id); }
  @Roles('ADMIN') @Post('connections/:id/enable') enable(@Param('id') id: string) { return this.plc.setEnabled(id, true); }
  @Roles('ADMIN') @Post('connections/:id/disable') disable(@Param('id') id: string) { return this.plc.setEnabled(id, false); }
  @Roles('ADMIN') @Post('connections/:id/test') test(@Param('id') id: string) { return this.plc.testConnection(id); }

  @Roles(...VIEW) @Get('connections/:id/tags') tags(@Param('id') id: string) { return this.plc.listTags(id); }
  @Roles('ADMIN') @Post('connections/:id/tags') addTag(@Param('id') id: string, @Body() body: any) { return this.plc.createTag(id, body); }
  @Roles('ADMIN') @Put('connections/:id/tags/:tagId') editTag(@Param('id') id: string, @Param('tagId') tagId: string, @Body() body: any) { return this.plc.updateTag(id, tagId, body); }
  @Roles('ADMIN') @Delete('connections/:id/tags/:tagId') removeTag(@Param('id') id: string, @Param('tagId') tagId: string) { return this.plc.deleteTag(id, tagId); }
}
